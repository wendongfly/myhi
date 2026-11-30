// ---------------------------------------------------------------------------
// 分身层 · M4 审批闸门（Gate）
//
//   产品强制，不靠 prompt 自觉：受闸门管的会话，claude 启动时带一个 PreToolUse 钩子（--settings 注入）。
//   claude 每次要调 Bash / PowerShell / MCP 工具前，钩子先把「要干什么」POST 给本机 myhi server：
//     · 没命中规则 → 立即放行（钩子什么都不输出，claude 照常执行）
//     · 命中规则（删除 / git push / 写库 / 对外写请求 / 发布 / 停服务 …）→ 暂停，会话里弹「批准 / 驳回」卡片，
//       同时往机主本人的通道推一条提醒；有人批准才放行，驳回或超时（默认 10 分钟）一律拦下，理由回给 AI
//     · myhi server 连不上 → 拦下（失败即拦截）
//   钩子跑在 claude 进程里、在 bypass 模式下照样生效；换模型 / 改 prompt 都绕不过。
//
//   边界（如实说明）：规则是正则，防的是 AI「顺手」做了危险动作，不是防一个存心绕过的对手
//   （比如把命令拆碎 / 写进脚本文件再执行）。常见的绕法（base64 解码后交给 shell、eval、curl | sh）已列入规则。
//
//   配置 twin.json：
//     "gates": { "enabled": true, "scope": "twin", "timeoutMin": 10, "notify": ["wecom"],
//                "rules": [{ "name": "部署脚本", "pattern": "deploy\\.sh" }],   // 追加的规则（正则，忽略大小写）
//                "allow": ["^psql -h ro-replica .* -f sql/weekly_brief\\.sql$"],   // 白名单：命中直接放行（优先于规则）
//                "useDefaults": true }
//     scope：twin = 只管「🧬 分身」会话（定时任务等无人值守场景，默认）；all = 机主的所有会话都管
// ---------------------------------------------------------------------------

import { randomBytes, randomUUID } from 'crypto';
import { join } from 'path';
import { homedir } from 'os';
import { writeFileSync, readFileSync, mkdirSync } from 'fs';
import { loadTwinConfig, isTwinOwner } from './twin.js';

const DEFAULT_TIMEOUT_MIN = 10;

// 默认规则：[名字, 正则, 前提正则(可选)]，匹配 Bash / PowerShell 的命令全文；有前提的要两个都命中
export const DEFAULT_RULES = [
  ['删除文件', /\brm\s+(-[a-zA-Z]*[rRf][a-zA-Z]*|--recursive|--force)\b|\bfind\b[^|;&]*\s-delete\b|\bRemove-Item\b[^|;]*-Recurse|\brmdir\s+\/s\b|\bdel\s+\/[sq]\b|\bshred\b/i],
  ['git 推送 / 改历史', /\bgit\s+(push|reset\s+--hard|clean\s+-[a-z]*f|branch\s+-D|tag\s+-d|filter-branch|filter-repo)\b|\bgit\s+.*--force\b/i],
  ['发布', /\b(npm|pnpm|yarn)\s+publish\b|\bdocker\s+push\b|\bgh\s+(pr\s+(create|merge|close)|release\s+create|issue\s+(create|close|comment)|api\b.*-X\s*(POST|PUT|PATCH|DELETE))|\bglab\s+(mr|issue|release)\s+(create|merge|close|note)\b/i],
  ['对外写请求', /\bcurl\b[^|;&]*(\s-X\s*["']?(POST|PUT|PATCH|DELETE)|\s--request\s+["']?(POST|PUT|PATCH|DELETE)|\s(-d|--data[a-z-]*|-F|--form|-T|--upload-file|--json)(\s|=))|\bwget\b[^|;&]*--(post-data|post-file|method)|\bInvoke-(WebRequest|RestMethod)\b[^|;]*-Method\s+(Post|Put|Patch|Delete)|\bhttpie?\s+(POST|PUT|PATCH|DELETE)\b/i],
  ['写数据库', /\b(DROP|TRUNCATE)\s+(TABLE|DATABASE|SCHEMA|INDEX|VIEW)\b|\bALTER\s+(TABLE|DATABASE|USER|ROLE)\b|\bDELETE\s+FROM\b|\bUPDATE\s+[\w."`\[\]]+\s+SET\b|\bINSERT\s+INTO\b|\b(GRANT|REVOKE)\s+\w+|\bredis-cli\b.*\b(DEL|FLUSHALL|FLUSHDB|SET|HSET|EXPIRE)\b|\bmongo(sh)?\b.*\.(drop|remove|delete\w*|update\w*|insert\w*)\(/i, /\b(psql|pgcli|mysql|mariadb|mycli|sqlite3|sqlcmd|osql|isql|sqlplus|clickhouse(-client)?|duckdb|cqlsh|usql|redis-cli|mongo(sh)?)\b|\.execute(many)?\s*\(|\bexec(ute)?\s+sql\b|<\s*\S+\.sql\b/i],   // 第三项：必须同时出现数据库客户端，免得 grep "DELETE FROM" 也被拦
  ['执行 SQL 文件', /(<\s*|\s(-f|--file|-i|--init-file)\s*|\bsource\s+|\\i\s+)\S*\.sql\b/i, /\b(psql|mysql|mariadb|sqlite3|sqlcmd|clickhouse(-client)?|duckdb|usql)\b/i],   // 文件内容看不到 → 拿不准就拦；只读查询放进 allow 白名单
  ['停服务 / 删容器', /\bdocker\s+(rm|rmi|stop|kill|restart|system\s+prune|volume\s+(rm|prune)|network\s+rm)\b|\bdocker[\s-]compose\b[^|;&]*\b(down|rm|stop|kill|restart)\b|\bkubectl\s+(delete|apply|scale|rollout|drain|cordon|replace|patch)\b|\bhelm\s+(install|upgrade|uninstall|rollback)\b|\bsystemctl\s+(stop|restart|disable|mask|kill)\b|\bservice\s+\S+\s+(stop|restart)\b|\b(shutdown|reboot|poweroff|halt)\b|\b(pkill|killall)\b|\btaskkill\b/i],
  ['发邮件 / 消息', /\b(sendmail|mailx?|mutt|swaks)\b|\bSend-MailMessage\b/i],
  ['改权限 / 定时任务', /\bchmod\s+(-R\s+)?[0-7]*7[0-7]{0,2}\s+\/|\bchown\s+-R\b|\bcrontab\s+(-r|-e|\S+\.cron|-\s*$)|\bschtasks\s+\/(create|delete)\b|\bauthorized_keys\b/i],
  ['混淆执行', /\bbase64\s+(-d|--decode)\b[^;]*\|\s*(ba|z|da)?sh\b|\|\s*(ba|z|da)?sh\s*(-s)?\s*$|\b(curl|wget)\b[^;]*\|\s*(sudo\s+)?(ba|z|da)?sh\b|\beval\s+["'$(`]|\bpython3?\s+-c\b[^;]*\b(os\.remove|shutil\.rmtree|subprocess|requests\.(post|put|delete))/i],
];
// MCP 工具：名字里像「写 / 发」的动作
const MCP_WRITE = /(^|_)(send|post|create|delete|remove|update|write|publish|merge|push|comment|reply|approve|close|edit|upload|transfer|pay)(_|$)/i;

const compile = (p) => { try { return new RegExp(p, 'i'); } catch { return null; } };

export function gateConfig(conf = loadTwinConfig()) {
  const g = conf?.gates && typeof conf.gates === 'object' ? conf.gates : {};
  return {
    enabled: !!conf && g.enabled !== false && conf.enabled !== false,
    scope: g.scope === 'all' ? 'all' : 'twin',
    timeoutMin: Math.min(120, Math.max(1, Number(g.timeoutMin) || DEFAULT_TIMEOUT_MIN)),
    notify: Array.isArray(g.notify) ? g.notify.map(String) : [],
    rules: [
      ...(g.useDefaults === false ? [] : DEFAULT_RULES.map(([name, re, need]) => ({ name, re, need }))),
      ...(Array.isArray(g.rules) ? g.rules : []).map((r) => ({ name: String(r?.name || '自定义规则'), re: compile(r?.pattern), tool: r?.tool ? compile(r.tool) : null })).filter((r) => r.re),
    ],
    allow: (Array.isArray(g.allow) ? g.allow : []).map(compile).filter(Boolean),
  };
}

/** 这个会话要不要挂闸门：分身会话（tag 分身）默认挂；scope=all 时机主的所有会话都挂 */
export function gateAppliesTo(session, cfg = gateConfig()) {
  if (!cfg.enabled || !session) return false;
  if (!isTwinOwner(session.owner)) return false;   // 别人的会话不归分身闸门管（也拿不到机主的推送通道）
  if ((session.tags || []).includes('分身')) return true;
  return cfg.scope === 'all';
}

/** 一次工具调用要不要审批：返回 null（放行）或 { rule, summary } */
export function matchGate(toolName, toolInput, cfg = gateConfig()) {
  const tool = String(toolName || '');
  let text;
  if (tool === 'Bash' || tool === 'PowerShell') text = String(toolInput?.command || '');
  else if (tool.startsWith('mcp__')) text = JSON.stringify(toolInput || {});
  else return null;
  const summary = tool.startsWith('mcp__') ? `${tool} ${text.slice(0, 400)}` : text.slice(0, 2000);
  // 白名单只认「单条命令」：带 ; && || | 换行 反引号 $( 的拼接命令一律不走白名单（防「白名单命令; rm -rf …」借道）
  const single = !/[;\n`]|&&|\|\||\||\$\(/.test(text);
  if (single && cfg.allow.some((re) => re.test(text))) return null;
  for (const r of cfg.rules) {
    if (r.tool && !r.tool.test(tool)) continue;
    if (!r.tool && tool.startsWith('mcp__')) continue;   // 默认 / 无 tool 的规则只管命令行
    if (r.re.test(text) && (!r.need || r.need.test(text))) return { rule: r.name, summary };
  }
  if (tool.startsWith('mcp__') && MCP_WRITE.test(tool.replace(/^mcp__[^_]+__/, ''))) return { rule: 'MCP 写操作', summary };
  return null;
}

// ── 待审批登记（server 进程内存；server 重启 = claude 进程也没了，没有要恢复的）──
const _pending = new Map();   // id → { view, resolve, timer }
const _listeners = new Set();

export function onGateChange(fn) { _listeners.add(fn); return () => _listeners.delete(fn); }
const changed = () => { for (const fn of _listeners) { try { fn(); } catch {} } };

export function listGates() { return [..._pending.values()].map((p) => p.view); }

/**
 * 发起一次审批，Promise 在有人决定 / 超时后 resolve：{ approve, by, reason }
 * view：{ sessionId, sessionTitle, tool, rule, summary, kind }
 */
export function requestGate(view, timeoutMin = DEFAULT_TIMEOUT_MIN) {
  const id = randomUUID();
  const deadline = Date.now() + timeoutMin * 60_000;
  const full = { ...view, id, at: Date.now(), deadline };
  return { id, view: full, promise: new Promise((resolve) => {
    const p = { view: full, resolve };
    p.timer = setTimeout(() => decideGate(id, false, '系统', `${timeoutMin} 分钟内没人审批，按规定默认驳回`), timeoutMin * 60_000);
    p.timer.unref?.();
    _pending.set(id, p);
    changed();
  }) };
}

export function decideGate(id, approve, by = '', reason = '') {
  const p = _pending.get(id);
  if (!p) return { ok: false, error: '这个审批已经处理过了（或已超时）' };
  clearTimeout(p.timer);
  _pending.delete(id);
  p.resolve({ approve: !!approve, by, reason });
  changed();
  return { ok: true };
}

// ── 钩子脚本 + claude settings 文件 ──
export const GATE_TOKEN = randomBytes(24).toString('hex');   // 每次 server 启动换一个；只有它拉起的 claude 进程拿得到

const HOOK_SRC = `// myhi 分身审批闸门钩子（myhi server 自动生成，改了会被覆盖）
// claude 的 PreToolUse 钩子：把工具调用交给 myhi 判定；连不上 myhi 时一律拦截（失败即拦截）
import http from 'http';
import https from 'https';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const out = (decision, reason) => {
    if (decision === 'pass') process.exit(0);
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } }));
    process.exit(0);
  };
  let ev = {};
  try { ev = JSON.parse(input); } catch {}
  const url = process.env.MYHI_GATE_URL;
  if (!url || !process.env.MYHI_GATE_TOKEN) return out('deny', 'myhi 审批闸门未就绪（缺少连接信息），这个操作已拦截。');
  const body = JSON.stringify({ sessionId: process.env.MYHI_SESSION_ID || '', tool_name: ev.tool_name, tool_input: ev.tool_input, cwd: ev.cwd });
  const u = new URL(url);
  const req = (u.protocol === 'https:' ? https : http).request(u, {
    method: 'POST', rejectUnauthorized: false,
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-myhi-gate': process.env.MYHI_GATE_TOKEN },
  }, (res) => {
    let s = ''; res.setEncoding('utf8');
    res.on('data', (c) => { s += c; });
    res.on('end', () => {
      let r = null; try { r = JSON.parse(s); } catch {}
      if (!r || !r.decision) return out('deny', 'myhi 审批闸门返回异常（HTTP ' + res.statusCode + '），这个操作已拦截。');
      out(r.decision, r.reason || '');
    });
  });
  req.on('error', (e) => out('deny', '连不上 myhi 审批闸门（' + e.message + '），危险操作一律拦截。'));
  req.end(body);
});
`;

/** 写钩子脚本 + 带钩子的 settings 文件（合并网关 env），返回给 claude 的 --settings 参数 */
export function gateSettingsArgs(gatewayEnv = null, cfg = gateConfig()) {
  const dir = join(homedir(), '.myhi');
  mkdirSync(dir, { recursive: true });
  const hook = join(dir, 'twin-gate-hook.mjs');
  const writeIfChanged = (f, s) => { let old = null; try { old = readFileSync(f, 'utf8'); } catch {} if (old !== s) writeFileSync(f, s, { mode: 0o600 }); };
  writeIfChanged(hook, HOOK_SRC);
  const settings = {
    ...(gatewayEnv ? { env: gatewayEnv } : {}),
    hooks: { PreToolUse: [{ matcher: 'Bash|PowerShell|mcp__.*', hooks: [{
      type: 'command',
      command: `"${process.execPath}" "${hook}"`,
      timeout: cfg.timeoutMin * 60 + 30,   // 秒；比审批超时多一点，让「超时驳回」由 myhi 给出带理由的结果
    }] }] },
  };
  const file = join(dir, 'claude-gate.settings.json');
  writeIfChanged(file, JSON.stringify(settings, null, 2));
  return ['--settings', file];
}
