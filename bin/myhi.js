#!/usr/bin/env node
import { spawn, execSync, execFileSync } from 'child_process';
import { connect } from 'net';
import { fileURLToPath } from 'url';
import { dirname, join, isAbsolute } from 'path';
import { randomBytes } from 'crypto';
import { mkdirSync, openSync, readFileSync, writeFileSync, unlinkSync, existsSync, chmodSync, symlinkSync } from 'fs';
import { homedir } from 'os';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// 解析 -p / --port 参数
const args = process.argv.slice(2);
let cmd = null;
let httpOnlyFlag = null; // null=不改；true=切 HTTP-only；false=切回 HTTPS
let hostFlag = null; // null=不改；否则持久化监听地址到 config.json（如 Tailscale IP，公网不可达）
for (let i = 0; i < args.length; i++) {
  if ((args[i] === '-p' || args[i] === '--port') && args[i + 1]) {
    process.env.PORT = args[i + 1];
    args.splice(i, 2); i--;
  } else if (args[i].startsWith('--port=')) {
    process.env.PORT = args[i].split('=')[1];
    args.splice(i, 1); i--;
  } else if ((args[i] === '--host' || args[i].startsWith('--host=')) && args[i].includes('=')) {
    hostFlag = args[i].split('=')[1]; args.splice(i, 1); i--;
  } else if (args[i] === '--host' && args[i + 1]) {
    hostFlag = args[i + 1]; args.splice(i, 2); i--;
  } else if (args[i] === '--http' || args[i] === '--no-https') {
    httpOnlyFlag = true; args.splice(i, 1); i--;
  } else if (args[i] === '--https') {
    httpOnlyFlag = false; args.splice(i, 1); i--;
  } else if (!cmd && (args[i] === 'http' || args[i] === 'https')) {
    // 不带横杠也认：`myhi http` / `myhi https`（以前会被当成「前台启动」，协议根本没切）
    httpOnlyFlag = args[i] === 'http'; args.splice(i, 1); i--;
  } else if (!cmd && !args[i].startsWith('-')) {
    cmd = args[i];
  }
}
if (!cmd) cmd = args[0];

// --version / -v：只打印版本号就退出，绝不启动 server（否则会起孤儿进程霸占端口）
if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../package.json'), 'utf8'));
    console.log(pkg.version);
  } catch (e) {
    console.error('读取版本失败:', e.message);
    process.exit(1);
  }
  process.exit(0);
}

const configDir = join(homedir(), '.myhi');
const pidFile = join(configDir, 'daemon.pid');
const logFile = join(configDir, 'daemon.log');
const configFile = join(configDir, 'config.json');

// --http / --https：持久化 HTTP-only 开关到 config.json，server 启动时读取（任何重启都保留，
// 不依赖环境变量从 daemon 往下传）。设完若没显式命令，就自动 restart 让它立刻生效。
if (httpOnlyFlag !== null) {
  try {
    mkdirSync(configDir, { recursive: true });
    let cfg = {};
    try { cfg = JSON.parse(readFileSync(configFile, 'utf8').replace(/^\uFEFF/, '')); } catch {}
    cfg.httpOnly = httpOnlyFlag;
    writeFileSync(configFile, JSON.stringify(cfg, null, 2));
    console.log(`[myhi] 已切换为 ${httpOnlyFlag ? 'HTTP（无 TLS，麦克风/摄像头等在非 localhost 会受限）' : 'HTTPS'} 模式，访问地址：${httpOnlyFlag ? 'http' : 'https'}://localhost:${process.env.PORT || 12300}/`);
    console.log(`[myhi] 配置写在 ${configFile}。若 myhi 是被别的程序（如第三方启动器）拉起的、这里改了不生效：在网页 设置 › 服务 › 访问协议 里切`);
  } catch (e) {
    console.error('[myhi] 写入 config.json 失败:', e.message);
    process.exit(1);
  }
  if (!cmd) cmd = 'restart'; // 无显式命令 → 切完直接重启使其生效
}

// --host <addr>：持久化监听地址到 config.json（server 启动时读取，任何重启都保留）。
// 典型用法：`myhi --host <Tailscale IP>` 把 myhi 只绑内网，公网不可达。设完自动 restart。
if (hostFlag !== null) {
  try {
    mkdirSync(configDir, { recursive: true });
    let cfg = {};
    try { cfg = JSON.parse(readFileSync(configFile, 'utf8').replace(/^\uFEFF/, '')); } catch {}
    cfg.host = hostFlag.trim() || undefined; // 空串 = 回到默认 0.0.0.0
    if (!cfg.host) delete cfg.host;
    writeFileSync(configFile, JSON.stringify(cfg, null, 2));
    console.log(`[myhi] 监听地址已设为 ${cfg.host || '0.0.0.0（全部接口）'}，重启后仍保留`);
  } catch (e) {
    console.error('[myhi] 写入 config.json 失败:', e.message);
    process.exit(1);
  }
  if (!cmd) cmd = 'restart';
}

// ── 工具函数 ──────────────────────────────────────────────

function readPid() {
  try { return parseInt(readFileSync(pidFile, 'utf8').trim(), 10); }
  catch { return null; }
}

// 进程状态：alive / denied / dead。
// denied：进程在，但当前权限探测不了 —— Windows 上 myhi 若是在「以管理员身份运行」的命令行里启动的，
// 普通命令行 process.kill(pid, 0) 会得到 EPERM；以前把它当成「不存在」，status 就误报「未运行」
function procState(pid) {
  if (!pid) return 'dead';
  try { process.kill(pid, 0); return 'alive'; }
  catch (e) { return e.code === 'EPERM' ? 'denied' : 'dead'; }
}
function isRunning(pid) { return procState(pid) !== 'dead'; }
const ELEVATED_TIP = process.platform === 'win32'
  ? '请在「以管理员身份运行」的命令行里执行'
  : '请用启动它的同一用户（如 sudo）执行';

// 端口上有没有程序在监听（pid 文件不在 / 不是本账号启动的 myhi 时，用来给出提示）
function portOpen(port) {
  return new Promise((r) => {
    const sk = connect({ port, host: '127.0.0.1' });
    const done = (v) => { sk.destroy(); r(v); };
    sk.once('connect', () => done(true)); sk.once('error', () => done(false));
    sk.setTimeout(1500, () => done(false));
  });
}
function listenerPid(port) {
  try {
    if (process.platform === 'win32') {
      const out = execSync('netstat -ano -p tcp', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true });
      const line = out.split('\n').find((l) => /LISTENING/i.test(l) && new RegExp(':' + port + '\\s').test(l));
      return line ? parseInt(line.trim().split(/\s+/).pop(), 10) || null : null;
    }
    const out = execSync(`ss -ltnp 'sport = :${port}'`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    const m = /pid=(\d+)/.exec(out); return m ? parseInt(m[1], 10) : null;
  } catch { return null; }
}

function stopDaemon() {
  const serverPidFile = join(configDir, 'server.pid');
  let stopped = false, denied = false;

  // 停止 daemon 进程
  const daemonPid = readPid();
  if (daemonPid && isRunning(daemonPid)) {
    try {
      process.kill(daemonPid, 'SIGTERM');
      try { unlinkSync(pidFile); } catch {}
      console.log(`[myhi] 已停止 daemon (PID ${daemonPid})`);
      stopped = true;
    } catch {
      console.log(`[myhi] 停不掉 daemon (PID ${daemonPid})：权限不够（它可能是以管理员身份或别的账号启动的），${ELEVATED_TIP} myhi stop`);
      denied = true;
    }
  } else if (daemonPid) {
    try { unlinkSync(pidFile); } catch {}
  }

  // 停止 server 进程（普通模式或残留进程）
  try {
    const serverPid = parseInt(readFileSync(serverPidFile, 'utf8').trim(), 10);
    if (serverPid && isRunning(serverPid)) {
      let ok = true;
      try {
        if (process.platform === 'win32') execSync(`taskkill /PID ${serverPid} /F /T`, { stdio: 'pipe', timeout: 5000, windowsHide: true });
        else process.kill(serverPid, 'SIGTERM');
      } catch { ok = false; }
      if (ok) {
        try { unlinkSync(serverPidFile); } catch {}
        console.log(`[myhi] 已停止 server (PID ${serverPid})`);
        stopped = true;
      } else {
        console.log(`[myhi] 停不掉 server (PID ${serverPid})：权限不够（它可能是以管理员身份或别的账号启动的），${ELEVATED_TIP} myhi stop`);
        denied = true;
      }
    } else if (serverPid) {
      try { unlinkSync(serverPidFile); } catch {}
    }
  } catch {}

  if (!stopped && !denied) console.log('[myhi] 没有正在运行的 myhi 进程');
  return stopped;
}

function startDaemon() {
  mkdirSync(configDir, { recursive: true });
  const out = openSync(logFile, 'a');
  // 启动守护进程（daemon.js），由它管理 server 子进程
  const child = spawn(process.execPath, [join(__dirname, 'daemon.js')], {
    detached: true,
    stdio: ['ignore', out, out],
    cwd: process.cwd(),
    env: { ...process.env },
    windowsHide: true,
  });
  child.unref();
  console.log(`[myhi] 已在后台启动 (PID ${child.pid})`);

  // 等待 server 启动，显示日志
  let waited = 0;
  const poll = setInterval(() => {
    waited += 500;
    try {
      const content = readFileSync(logFile, 'utf8');
      const lines = content.split('\n');
      // 找到最新的启动信息
      let startIdx = -1;
      for (let i = lines.length - 1; i >= 0; i--) { if (lines[i].includes('━━━━')) { startIdx = i; break; } }
      if (startIdx >= 0) {
        clearInterval(poll);
        // 显示从启动横幅开始的日志
        const recent = lines.slice(Math.max(0, startIdx - 1));
        console.log(recent.join('\n'));
        process.exit(0);
      }
    } catch {}
    if (waited > 10000) {
      clearInterval(poll);
      console.log(`[myhi] 停止: myhi stop`);
      console.log(`[myhi] 日志: myhi log`);
      console.log(`[myhi] 管理: http://localhost:${process.env.PORT || 12300}/admin`);
      process.exit(0);
    }
  }, 500);
}

// ── 命令分发 ──────────────────────────────────────────────

if (cmd === 'attach') {
  process.argv.splice(2, 1);
  await import('../dist/attach.js');

} else if (cmd === 'twin') {
  // 分身层（~/.myhi/twin/）：M1 全局记忆。逻辑在 src/twin.js，构建时原样拷到 dist/twin.js
  const { initTwin, twinStatus } = await import('../dist/twin.js');
  const sub = process.argv[3];
  if (sub === 'init') {
    const nameIdx = process.argv.indexOf('--name');
    const { paths, made } = initTwin({ name: nameIdx > 0 ? process.argv[nameIdx + 1] : '' });
    console.log(made.length ? `[myhi] 分身目录已就绪：${paths.dir}\n  新建：\n    ${made.join('\n    ')}` : `[myhi] 分身目录已存在，未改动：${paths.dir}`);
    console.log(`  往 ${paths.index} 写索引（格式同 Claude Code 的 MEMORY.md）；新开 / 重启的会话即可读到`);
  } else if (!sub || sub === 'status') {
    const st = twinStatus();
    if (!st.exists) {
      console.log(`[myhi] 还没有分身（${st.paths.dir} 不存在），行为与原来一致。用 myhi twin init [--name 你的名字] 创建`);
    } else {
      console.log(`[myhi] 分身目录：${st.paths.dir}`);
      console.log(`  全局记忆注入：${st.enabled ? '开' : '关'}　索引 ${st.entries} 条 / ${st.indexChars} 字符（上限 ${st.maxChars}，超出按行截断）`);
      console.log(`  可用账号：机主（主口令会话）${(st.conf.users || []).length ? ' + ' + st.conf.users.join(', ') : ''}`);
    }
  } else if (sub === 'list' || sub === 'ls') {
    const { loadTasks, loadSchedState, nextRunAt, twinExists } = await import('../dist/twin.js');
    if (!twinExists()) { console.log('[myhi] 还没有分身，先 myhi twin init'); process.exit(0); }
    const { tasks, errors } = loadTasks();
    const state = loadSchedState();
    if (!tasks.length) console.log('[myhi] 还没有分身定时任务。用 myhi twin add 添加');
    for (const t of tasks) {
      const st = state[t.id] || {};
      const n = nextRunAt(t, st);
      console.log(`  ${t.enabled ? '●' : '○'} ${t.id}  「${t.name}」  ${t.cron ? 'cron ' + t.cron : '一次性 ' + new Date(t.at).toLocaleString('zh-CN')}`);
      console.log(`      下次：${n ? n.toLocaleString('zh-CN') : '—'}　上次：${st.lastRunAt ? new Date(st.lastRunAt).toLocaleString('zh-CN') + ' ' + (st.lastStatus || '') : '—'}${st.lastNote ? '（' + st.lastNote + '）' : ''}`);
    }
    if (errors.length) console.log('\n  ⚠ scheduled.json 里有写错的任务（已忽略）：\n    ' + errors.join('\n    '));
  } else if (sub === 'add') {
    const { normalizeTask, loadRawTasks, saveRawTasks, twinExists, cronNext } = await import('../dist/twin.js');
    if (!twinExists()) { console.log('[myhi] 还没有分身，先 myhi twin init'); process.exit(1); }
    const opt = (k) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : undefined; };
    const raw = { id: process.argv[4], name: opt('name'), cron: opt('cron'), at: opt('at'), prompt: opt('prompt'), cwd: opt('cwd'), model: opt('model') };
    if (process.argv.includes('--fresh')) raw.fresh = true;
    if (process.argv.includes('--no-catchup')) raw.catchUp = false;
    if (opt('timeout')) raw.timeoutMin = Number(opt('timeout'));
    if (opt('push') !== undefined) raw.push = opt('push').split(',').map((x) => x.trim()).filter(Boolean);
    if (opt('push-on')) raw.pushOn = opt('push-on');
    for (const k of Object.keys(raw)) if (raw[k] === undefined) delete raw[k];
    const r = normalizeTask(raw);
    if (r.error) {
      console.log(`[myhi] ${r.error}\n用法: myhi twin add <id> --cron "3 9 * * 1" --prompt "生成本周管理简报" [--name 周简报] [--cwd 目录] [--model 模型] [--fresh] [--no-catchup] [--timeout 分钟]\n      一次性任务把 --cron 换成 --at "2026-12-01T09:00"`);
      process.exit(1);
    }
    const list = loadRawTasks();
    const i = list.findIndex((t) => t?.id === raw.id);
    if (i >= 0) list[i] = { ...list[i], ...raw }; else list.push({ ...raw, createdAt: new Date().toISOString() });
    saveRawTasks(list);
    const n = r.task.cron ? cronNext(r.task.cron) : new Date(r.task.at);
    console.log(`[myhi] 已${i >= 0 ? '更新' : '添加'}分身任务 ${raw.id}，下次：${n ? n.toLocaleString('zh-CN') : '（这个 cron 一年内都不会触发，检查一下）'}。myhi server 15 秒内生效`);
  } else if (sub === 'remove' || sub === 'rm') {
    const { loadRawTasks, saveRawTasks } = await import('../dist/twin.js');
    const id = process.argv[4];
    const list = loadRawTasks();
    const left = list.filter((t) => t?.id !== id);
    if (left.length === list.length) { console.log(`[myhi] 没有 id 为 ${id} 的任务`); process.exit(1); }
    saveRawTasks(left);
    console.log(`[myhi] 已删除分身任务 ${id}（它的分身会话保留在任务列表里，不需要可以手动删）`);
  } else if (sub === 'enable' || sub === 'disable') {
    const { loadRawTasks, saveRawTasks } = await import('../dist/twin.js');
    const id = process.argv[4];
    const list = loadRawTasks();
    const t = list.find((x) => x?.id === id);
    if (!t) { console.log(`[myhi] 没有 id 为 ${id} 的任务`); process.exit(1); }
    t.enabled = sub === 'enable';
    saveRawTasks(list);
    console.log(`[myhi] 分身任务 ${id} 已${t.enabled ? '启用' : '停用'}`);
  } else if (sub === 'run') {
    const { loadTasks, requestRun } = await import('../dist/twin.js');
    const id = process.argv[4];
    if (!loadTasks().tasks.some((t) => t.id === id)) { console.log(`[myhi] 没有 id 为 ${id} 的任务（myhi twin list 看看）`); process.exit(1); }
    requestRun(id);
    console.log(`[myhi] 已请求立即运行 ${id}：myhi server 15 秒内开跑（server 没在运行的话，等它启动后跑）。过程在任务列表的「🧬 分身·…」会话里看`);
  } else if (sub === 'channels') {
    const { loadTwinConfig } = await import('../dist/twin.js');
    const conf = loadTwinConfig();
    if (!conf) { console.log('[myhi] 还没有分身，先 myhi twin init'); process.exit(0); }
    console.log('  web        myhi-web   内置：落进分身会话，首页卡片亮「新完成」');
    for (const [name, c] of Object.entries(conf.channels || {})) {
      console.log(`  ${name.padEnd(10)} ${String(c?.type || '?').padEnd(10)} ${c?.self ? '发给本人' : '⚠ 发给他人（自动推送要等审批闸门 M4）'}${c?.maxBytes ? '　上限 ' + c.maxBytes + ' 字节' : ''}`);
    }
    if (!Object.keys(conf.channels || {}).length) console.log(`\n  在 ~/.myhi/twin/twin.json 的 "channels" 里声明，例如：
    "me":    { "type": "command", "command": "bash ~/bin/push_me.sh", "self": true, "maxBytes": 3800 }
    "wecom": { "type": "wecom-app", "corpId": "ww…", "agentId": 1000002, "secret": "WECOM_APP_SECRET", "toUser": "你的企微 userid", "self": true }
  command：markdown 从 stdin 传给命令，myhi 密钥库作为环境变量；退出码 0 且最后一行 JSON 的 errcode 为 0（或没有）= 成功
  wecom-app：secret 写密钥库里的名字（会话页「🔑 密钥」录入），不写明文`);
  } else if (sub === 'push') {
    const { requestPush } = await import('../dist/twin.js');
    const ch = process.argv[4];
    if (!ch) { console.log('用法: myhi twin push <通道> [内容]（不写内容发一条测试消息）'); process.exit(1); }
    const resFile = requestPush(ch, process.argv.slice(5).join(' '));
    console.log(`[myhi] 已交给 myhi server 发送（通道 ${ch}），等结果…`);
    const { existsSync: ex2, unlinkSync } = await import('fs');
    let r = null;
    for (let i = 0; i < 60 && !r; i++) {
      await new Promise((res) => setTimeout(res, 1000));
      if (ex2(resFile)) { try { r = JSON.parse(readFileSync(resFile, 'utf8')); unlinkSync(resFile); } catch {} }
    }
    if (!r) { console.log('[myhi] 60 秒没等到结果：myhi server 在运行吗？（myhi status）'); process.exit(1); }
    console.log(r.ok ? `[myhi] ✅ 发送成功${r.errcode != null ? '（errcode=' + r.errcode + '）' : ''}` : `[myhi] ❌ 发送失败：${r.error}`);
    process.exit(r.ok ? 0 : 1);
  } else if (sub === 'gate' || sub === 'gates') {
    const { gateConfig, matchGate } = await import('../dist/twin-gate.js');
    const { twinExists } = await import('../dist/twin.js');
    if (!twinExists()) { console.log('[myhi] 还没有分身，先 myhi twin init'); process.exit(0); }
    const cfg = gateConfig();
    if (process.argv[4] === 'test') {
      const cmd = process.argv.slice(5).join(' ');
      if (!cmd) { console.log('用法: myhi twin gate test "要试判的命令"'); process.exit(1); }
      const m = matchGate('Bash', { command: cmd }, cfg);
      console.log(m ? `[myhi] 🛡 会被拦下等审批：${m.rule}` : '[myhi] ✅ 不需要审批，直接放行');
      process.exit(0);
    }
    console.log(`[myhi] 审批闸门：${cfg.enabled ? '开' : '关'}　范围：${cfg.scope === 'all' ? '机主的所有会话' : '「🧬 分身」会话'}　超时 ${cfg.timeoutMin} 分钟自动驳回`);
    console.log('  拦截规则：' + cfg.rules.map((r) => r.name).join('、'));
    console.log(`  白名单 ${cfg.allow.length} 条　审批提醒推到：${cfg.notify.length ? cfg.notify.join('、') : '（只在会话里弹卡片）'}`);
    console.log(`  发给他人的推送：一律先审批
  改配置：~/.myhi/twin/twin.json 的 "gates"：
    { "enabled": true, "scope": "twin" | "all", "timeoutMin": 10, "notify": ["wecom"],
      "rules": [{ "name": "部署", "pattern": "deploy\\.sh" }], "allow": ["^psql .* -f sql/weekly_brief\\.sql$"] }
  试判：myhi twin gate test "git push origin main"`);
  } else if (sub === 'connectors') {
    const { loadConnectors, connectorRoots } = await import('../dist/twin-connectors.js');
    const { connectors, shadowed } = loadConnectors();
    if (!connectors.length) console.log(`[myhi] 还没有连接器。放在：\n  ${connectorRoots().map((r) => r.dir + '/<名字>/connector.json（' + r.source + '）').join('\n  ')}`);
    for (const c of connectors) {
      const qs = Object.entries((c.type === 'http' ? c.endpoints : c.queries) || {});
      console.log(`  ${c.error ? '✗' : '✓'} ${c.name}${c.title ? '  ' + c.title : ''}　[${c.type || '?'} · ${c.source}${c.adhoc ? ' · 可临时查询' : ''}]`);
      if (c.error) console.log(`      ⚠ ${c.error}`);
      for (const [q, d] of qs) console.log(`      - ${q}${d?.desc ? '：' + d.desc : ''}`);
    }
    for (const x of shadowed) console.log(`  ○ ${x.name}（${x.source}）被${x.by}的同名连接器盖住，没加载`);
  } else if (sub === 'query' || sub === 'q') {
    const { runConnector } = await import('../dist/twin-connectors.js');
    const name = process.argv[4];
    const rest = process.argv.slice(5);
    const opts = { params: {} };
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--sql') opts.sql = rest[++i];
      else if (a === '--path') opts.path = rest[++i];
      else if (a === '--health') opts.health = true;
      else if (a === '--param' || a === '-p') { const kv = String(rest[++i] || ''); const k = kv.indexOf('='); if (k > 0) opts.params[kv.slice(0, k)] = kv.slice(k + 1); }
      else if (!a.startsWith('--') && !opts.query) opts.query = a;
    }
    if (!name || (!opts.query && !opts.sql && !opts.path && !opts.health)) {
      console.log(`用法: myhi twin query <连接器> <查询名> [--param 名=值 …]
      myhi twin query <连接器> --sql "SELECT …"     临时只读 SQL（连接器开了 adhoc）
      myhi twin query <连接器> --path /api/…        临时 GET（http 连接器开了 adhoc）
      myhi twin query <连接器> --health             连通性检查`);
      process.exit(1);
    }
    const r = await runConnector(name, opts);
    if (r.out) process.stdout.write(r.out.endsWith('\n') ? r.out : r.out + '\n');
    if (r.truncated) console.error('[myhi] 结果超过 5MB，已截断');
    if (!r.ok) { console.error(`[myhi] ❌ ${r.err}`); process.exit(1); }
    if (opts.health) console.error(`[myhi] ✅ ${name} 连通（${r.ms}ms）`);
    process.exit(0);
  } else if (sub === 'check') {
    const { checkRepo } = await import('../dist/twin-connectors.js');
    const { execFileSync } = await import('child_process');
    const target = process.argv[4] || process.cwd();
    let root, files;
    try {
      root = execFileSync('git', ['-C', target, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      // git add -A 会带上的：已跟踪 + 没被忽略的新文件
      files = execFileSync('git', ['-C', root, 'ls-files', '-co', '--exclude-standard', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
    } catch { console.log(`[myhi] ${target} 不是 git 仓库`); process.exit(2); }
    const r = checkRepo(root, files);
    if (!r.findings.length) { console.log(`[myhi] ✅ ${root}${r.isAssets ? '（分身资产仓库）' : ''}：扫了 ${r.scanned} 个文件，没发现分身文件 / 密钥混入`); process.exit(0); }
    console.log(`[myhi] ⚠ ${root}${r.isAssets ? '（分身资产仓库）' : ''}：发现 ${r.findings.length} 处，提交前请处理（移出仓库或加进 .gitignore）：`);
    for (const f of r.findings) console.log(`  [${f.level}] ${f.file}　${f.why}`);
    process.exit(1);
  } else if (sub === 'runs' || sub === 'log') {
    const { readRuns } = await import('../dist/twin.js');
    const runs = readRuns(Number(process.argv[5]) || 20, process.argv[4] && !/^\d+$/.test(process.argv[4]) ? process.argv[4] : null);
    if (!runs.length) console.log('[myhi] 还没有运行记录');
    for (const r of runs.reverse()) {
      console.log(`  ${new Date(r.ts).toLocaleString('zh-CN')}  ${r.task}  ${r.status}${r.durationSec != null ? ' ' + r.durationSec + 's' : ''}${r.note ? '  ' + r.note : ''}`);
      if (r.file) console.log(`      产出：${r.file}`);
    }
  } else {
    console.log(`用法:
  myhi twin init [--name 名字]   创建分身目录 ~/.myhi/twin/（已有文件不覆盖）
  myhi twin status              查看分身状态
  myhi twin list                列出分身定时任务（下次 / 上次运行）
  myhi twin add <id> --cron "3 9 * * 1" --prompt "..." [--name 名字] [--cwd 目录] [--model 模型] [--fresh] [--no-catchup] [--timeout 分钟]
                [--push 通道1,通道2] [--push-on always|ok|error]
                                添加 / 更新任务（一次性用 --at "2026-12-01T09:00"）；跑完把结果推到这些通道
  myhi twin channels            列出推送通道（及配置示例）
  myhi twin push <通道> [内容]  测试推送（交给正在跑的 myhi server 发）
  myhi twin connectors          列出只读连接器（本机 connectors/ + 资产仓库 assets/connectors/）
  myhi twin query <连接器> <查询名> [--param 名=值]   取数（也可 --sql "SELECT …" / --health）
  myhi twin check [目录]        检查 git 仓库里有没有混入分身文件 / 密钥明文（提交前跑）
  myhi twin gate                查看审批闸门（危险操作先批准再执行）
  myhi twin gate test "命令"    试判一条命令会不会被拦
  myhi twin remove <id>         删除任务
  myhi twin enable|disable <id> 启用 / 停用
  myhi twin run <id>            立即运行一次（交给正在跑的 myhi server）
  myhi twin runs [id] [条数]    最近运行记录`);
  }
  process.exit(0);

} else if (cmd === 'stop') {
  stopDaemon();

} else if (cmd === 'restart') {
  stopDaemon();
  await new Promise(r => setTimeout(r, 500));
  startDaemon();
  process.exit(0);

} else if (cmd === 'status') {
  const pkgVersion = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../package.json'), 'utf8')).version;
  const daemonPid = readPid();
  let serverPid = null;
  try { serverPid = parseInt(readFileSync(join(configDir, 'server.pid'), 'utf8').trim(), 10); } catch {}
  const dState = procState(daemonPid), sState = procState(serverPid);
  const daemonAlive = dState !== 'dead';
  const serverAlive = sState !== 'dead';
  if (daemonAlive || serverAlive) {
    const mode = daemonAlive ? 'daemon' : '前台';
    const pid = daemonAlive ? daemonPid : serverPid;
    let httpOnly = false; try { httpOnly = !!JSON.parse(readFileSync(configFile, 'utf8').replace(/^\uFEFF/, '')).httpOnly; } catch {}
    console.log(`[myhi] v${pkgVersion} 运行中 (${mode}, PID ${pid})，访问地址 ${httpOnly ? 'http' : 'https'}://localhost:${process.env.PORT || 12300}/`);
    if ((daemonAlive ? dState : sState) === 'denied') console.log(`[myhi] 注意：它是以更高权限（管理员 / 别的账号）启动的，${ELEVATED_TIP} myhi stop / restart 才能管理它`);
  } else {
    const port = parseInt(process.env.PORT || '12300', 10);
    if (await portOpen(port)) {
      const lp = listenerPid(port);
      console.log(`[myhi] v${pkgVersion} 本账号没有记录到运行中的 myhi，但端口 ${port} 正在被${lp ? ` PID ${lp} ` : '某个程序'}监听`);
      console.log(`[myhi] 多半是 myhi 以管理员身份、或用另一个系统账号启动的，${ELEVATED_TIP} myhi status / myhi stop`);
      if (process.platform === 'win32' && lp) console.log(`[myhi] 也可以在管理员命令行里直接结束它：taskkill /PID ${lp} /F /T`);
    } else {
      console.log(`[myhi] v${pkgVersion} 未运行`);
    }
  }

} else if (cmd === 'log' || cmd === 'logs') {
  try {
    const content = readFileSync(logFile, 'utf8');
    const lines = content.split('\n');
    const n = parseInt(process.argv[3], 10) || 50;
    console.log(lines.slice(-n).join('\n'));
  } catch {
    console.log('[myhi] 日志文件不存在');
  }

} else if (cmd === 'exclusive') {
  // 独占模式开关
  const { existsSync } = await import('fs');
  const usersFile = join(configDir, 'users.json');
  function loadCfg() {
    try { if (existsSync(usersFile)) return JSON.parse(readFileSync(usersFile, 'utf8')); } catch {}
    return { users: {} };
  }
  function saveCfg(data) {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(usersFile, JSON.stringify(data, null, 2), { mode: 0o600 });
  }

  const sub = args[args.indexOf('exclusive') + 1] || process.argv[3];
  if (sub === 'on' || sub === 'enable') {
    const data = loadCfg();
    data.exclusive = true;
    saveCfg(data);
    console.log('[myhi] 独占模式已开启（同一时间只允许一个账号登录）');
  } else if (sub === 'off' || sub === 'disable') {
    const data = loadCfg();
    data.exclusive = false;
    saveCfg(data);
    console.log('[myhi] 独占模式已关闭（允许多人同时登录）');
  } else {
    const data = loadCfg();
    const mode = data.exclusive ? '开启' : '关闭';
    console.log(`[myhi] 独占模式: ${mode}`);
    console.log(`\n用法:
  myhi exclusive on     开启独占模式（同一时间只允许一个账号）
  myhi exclusive off    关闭独占模式（允许多人同时登录）`);
  }

} else if (cmd === 'user') {
  // 用户管理：直接读写 ~/.myhi/users.json，不依赖 src/
  const { existsSync } = await import('fs');
  const usersFile = join(configDir, 'users.json');

  function loadUsersFile() {
    try {
      if (existsSync(usersFile)) return JSON.parse(readFileSync(usersFile, 'utf8'));
    } catch {}
    return { users: {} };
  }
  function saveUsersFile(data) {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(usersFile, JSON.stringify(data, null, 2), { mode: 0o600 });
  }

  const sub = args[args.indexOf('user') + 1] || process.argv[3];
  if (sub === 'list' || sub === 'ls') {
    const data = loadUsersFile();
    const entries = Object.entries(data.users || {});
    if (entries.length === 0) {
      console.log('[myhi] 还没有用户，使用 myhi user add <密码> <名称> <目录> 添加');
    } else {
      console.log('\n  密码\t\t名称\t\t目录');
      console.log('  ────\t\t────\t\t────');
      for (const [pwd, info] of entries) {
        const masked = pwd.slice(0, 2) + '*'.repeat(pwd.length - 2);
        console.log(`  ${masked}\t\t${info.name}\t\t${info.dir}`);
      }
      console.log();
    }
  } else if (sub === 'add') {
    const pwd  = process.argv[4];
    const name = process.argv[5];
    const dir  = process.argv[6];
    if (!pwd || !name || !dir) {
      console.log('用法: myhi user add <密码> <名称> <目录>');
      console.log('示例: myhi user add 1234 张三 D:\\project\\app1');
      process.exit(1);
    }
    mkdirSync(dir, { recursive: true });
    // 为用户创建独立的 git 配置（隔离凭据）
    const gitconfigPath = join(dir, '.gitconfig');
    const gitcredPath = join(dir, '.git-credentials');
    if (!existsSync(gitconfigPath)) {
      writeFileSync(gitconfigPath, `[credential]\n\thelper = store --file ${gitcredPath.replace(/\\/g, '/')}\n[user]\n\tname = ${name}\n`, { mode: 0o600 });
      console.log(`[myhi] 已创建 git 配置: ${gitconfigPath}`);
    }
    const data = loadUsersFile();
    data.users[pwd] = { name, dir };
    saveUsersFile(data);
    console.log(`[myhi] 已添加用户 "${name}" (目录: ${dir})`);
  } else if (sub === 'remove' || sub === 'rm') {
    const pwd = process.argv[4];
    if (!pwd) {
      console.log('用法: myhi user remove <密码>');
      process.exit(1);
    }
    const data = loadUsersFile();
    if (data.users[pwd]) {
      delete data.users[pwd];
      saveUsersFile(data);
      console.log(`[myhi] 已删除用户`);
    } else {
      console.log('[myhi] 未找到该密码对应的用户');
    }
  } else {
    console.log(`
用户管理命令:
  myhi user list                      列出所有用户
  myhi user add <密码> <名称> <目录>  添加用户
  myhi user remove <密码>             删除用户

示例:
  myhi user add 1234 张三 D:\\project\\app1
  myhi user add 5678 李四 D:\\project\\app2
  myhi user list
  myhi user remove 1234
`);
  }

} else if (cmd === 'ssh') {
  // SSH 账号管理：为 myhi 用户创建系统 SSH 账号，隔离目录权限
  const { existsSync } = await import('fs');
  const { platform } = await import('os');
  const usersFile = join(configDir, 'users.json');
  const isWindows = platform() === 'win32';

  function loadUsersFile() {
    try { if (existsSync(usersFile)) return JSON.parse(readFileSync(usersFile, 'utf8')); } catch {}
    return { users: {} };
  }
  function saveUsersFile(data) {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(usersFile, JSON.stringify(data, null, 2), { mode: 0o600 });
  }

  function run(cmd, opts = {}) {
    try {
      return execSync(cmd, { encoding: 'utf8', stdio: opts.silent ? 'pipe' : 'inherit', ...opts }).trim();
    } catch (e) {
      if (!opts.ignoreError) { console.error(`[myhi] 命令失败: ${cmd}\n${e.stderr || e.message}`); process.exit(1); }
      return '';
    }
  }

  // 以参数数组执行，不经 shell：用户名 / 目录 / 密码里的 $()、引号都只是普通字符
  function runArgs(file, args, opts = {}) {
    try {
      return String(execFileSync(file, args, { encoding: 'utf8', stdio: opts.input != null ? ['pipe', 'pipe', 'pipe'] : 'pipe', input: opts.input })).trim();
    } catch (e) {
      if (!opts.ignoreError) { console.error(`[myhi] 命令失败: ${file} ${args.join(' ')}\n${e.stderr || e.message}`); process.exit(1); }
      return '';
    }
  }

  function findUserByName(name) {
    const data = loadUsersFile();
    for (const [pwd, info] of Object.entries(data.users || {})) {
      if (info.name === name) return { pwd, ...info };
    }
    return null;
  }

  const sub = args[args.indexOf('ssh') + 1] || process.argv[3];

  if (sub === 'add' || sub === 'setup') {
    const myName = process.argv[4];
    const sshPass = process.argv[5];
    if (!myName) {
      console.log('用法: myhi ssh add <myhi用户名> [SSH密码]');
      console.log('示例: myhi ssh add 张三 mypassword');
      console.log('\n将为 myhi 用户创建系统 SSH 账号，绑定到该用户的项目目录');
      process.exit(1);
    }

    const user = findUserByName(myName);
    if (!user) { console.log(`[myhi] 未找到 myhi 用户 "${myName}"，请先 myhi user add`); process.exit(1); }

    const dir = user.dir;
    // 目录要是普通的绝对路径：它会被 chown -R / chmod，以 root 执行
    if (!dir || typeof dir !== 'string' || !isAbsolute(dir) || /[\0\r\n]/.test(dir) || dir === '/' || /^[A-Za-z]:\\?$/.test(dir)) {
      console.log(`[myhi] 用户 "${myName}" 的项目目录不合法：${dir || '（空）'}`); process.exit(1);
    }
    // SSH 用户名：myhi-<name> (ASCII 化)
    const rnd = (n) => randomBytes(n).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, n);
    const sshUser = ('myhi-' + myName.replace(/[^a-zA-Z0-9_-]/g, '') || 'myhi-') + (/^[a-zA-Z0-9_-]+$/.test(myName) ? '' : '-' + rnd(4).toLowerCase());
    const sshPassword = sshPass || rnd(16) + 'A1!';
    if (/[:\r\n]/.test(sshPassword)) { console.log('[myhi] SSH 密码不能含冒号或换行'); process.exit(1); }

    console.log(`[myhi] 创建 SSH 账号...`);
    console.log(`  myhi 用户: ${myName}`);
    console.log(`  项目目录:  ${dir}`);
    console.log(`  SSH 用户:  ${sshUser}`);

    if (isWindows) {
      // ── Windows ──
      // 创建本地用户
      runArgs('net', ['user', sshUser, sshPassword, '/add', '/y'], { ignoreError: true });
      runArgs('net', ['user', sshUser, sshPassword, '/y'], { ignoreError: true });

      // 设置目录权限
      mkdirSync(dir, { recursive: true });
      // 上级目录：允许穿越（Traverse）但不允许列目录
      const parent = join(dir, '..');
      runArgs('icacls', [parent, '/grant', `${sshUser}:(RC,S,X,RA,REA)`], { ignoreError: true });
      // 用户自己的目录：完全控制
      runArgs('icacls', [dir, '/grant', `${sshUser}:(OI)(CI)F`]);

      // 在用户 home 下创建 project 符号链接
      const userHome = `C:\\Users\\${sshUser}`;
      if (!existsSync(userHome)) mkdirSync(userHome, { recursive: true });
      const link = join(userHome, 'project');
      if (!existsSync(link)) {
        try { symlinkSync(dir, link, 'dir'); } catch {}
      }

      // 确保 OpenSSH Server 已启动
      run('powershell -Command "Start-Service sshd 2>$null; Set-Service -Name sshd -StartupType Automatic 2>$null"', { silent: true, ignoreError: true });

    } else {
      // ── Linux / Ubuntu ──
      // 创建系统用户，home 指向项目目录
      if (!runArgs('id', ['-u', sshUser], { ignoreError: true })) runArgs('useradd', ['-m', '-d', `/home/${sshUser}`, '-s', '/bin/bash', sshUser], { ignoreError: true });
      runArgs('chpasswd', [], { input: `${sshUser}:${sshPassword}\n` });   // 密码走 stdin，不进命令行

      mkdirSync(dir, { recursive: true });

      // 在用户 home 下创建 project 符号链接
      const homeDir = `/home/${sshUser}`;
      const link = `${homeDir}/project`;
      runArgs('ln', ['-sfn', '--', dir, link], { ignoreError: true });
      runArgs('chown', ['-h', `${sshUser}:${sshUser}`, '--', link], { ignoreError: true });

      // 项目目录：设置为该用户所有
      runArgs('chown', ['-R', `${sshUser}:${sshUser}`, '--', dir], { ignoreError: true });

      // 上级目录权限：移除 others 的读和执行
      const parent = join(dir, '..');
      runArgs('chmod', ['711', '--', parent], { ignoreError: true });
      // 用户自己的目录
      runArgs('chmod', ['700', '--', dir], { ignoreError: true });

      // 确保 SSH 服务运行
      run('systemctl enable ssh 2>/dev/null; systemctl start ssh 2>/dev/null || service ssh start 2>/dev/null', { silent: true, ignoreError: true });
    }

    // 保存 SSH 映射到 users.json
    const data = loadUsersFile();
    if (data.users[user.pwd]) {
      data.users[user.pwd].sshUser = sshUser;
      saveUsersFile(data);
    }

    console.log(`\n  ✓ SSH 账号创建成功！`);
    console.log(`  ┌─────────────────────────────────`);
    console.log(`  │ SSH 用户名: ${sshUser}`);
    console.log(`  │ SSH 密码:   ${sshPassword}`);
    console.log(`  │ 项目目录:   ${dir}`);
    console.log(`  └─────────────────────────────────`);
    console.log(`\n  VS Code 连接方式:`);
    console.log(`    1. 安装 Remote-SSH 扩展`);
    console.log(`    2. 按 F1 → "Remote-SSH: Connect to Host"`);
    console.log(`    3. 输入: ${sshUser}@<服务器IP>`);
    console.log(`    4. 打开目录: ~/project`);

  } else if (sub === 'list' || sub === 'ls') {
    const data = loadUsersFile();
    const entries = Object.entries(data.users || {}).filter(([, info]) => info.sshUser);
    if (entries.length === 0) {
      console.log('[myhi] 还没有 SSH 账号，使用 myhi ssh add <用户名> 创建');
    } else {
      console.log('\n  myhi用户\tSSH账号\t\t\t目录');
      console.log('  ────────\t───────\t\t\t────');
      for (const [, info] of entries) {
        console.log(`  ${info.name}\t\t${info.sshUser}\t\t${info.dir}`);
      }
      console.log();
    }

  } else if (sub === 'remove' || sub === 'rm') {
    const myName = process.argv[4];
    if (!myName) { console.log('用法: myhi ssh remove <myhi用户名>'); process.exit(1); }

    const user = findUserByName(myName);
    if (!user || !user.sshUser) { console.log(`[myhi] 未找到 "${myName}" 的 SSH 账号`); process.exit(1); }

    const sshUser = user.sshUser;
    console.log(`[myhi] 删除 SSH 账号: ${sshUser}`);

    if (isWindows) {
      run(`net user "${sshUser}" /delete`, { silent: true, ignoreError: true });
    } else {
      run(`userdel "${sshUser}" 2>/dev/null`, { silent: true, ignoreError: true });
      // 不删除 home，避免误删项目数据
    }

    const data = loadUsersFile();
    if (data.users[user.pwd]) {
      delete data.users[user.pwd].sshUser;
      saveUsersFile(data);
    }
    console.log(`[myhi] 已删除 SSH 账号 "${sshUser}"（项目目录保留）`);

  } else {
    console.log(`
SSH 账号管理：为 myhi 用户创建独立的 SSH 开发账号

  myhi ssh add <用户名> [密码]    创建 SSH 账号（绑定到 myhi 用户的项目目录）
  myhi ssh list                   列出所有 SSH 账号
  myhi ssh remove <用户名>        删除 SSH 账号（保留项目目录）

示例:
  myhi user add 1234 张三 /data/projects/zhangsan   # 先添加 myhi 用户
  myhi ssh add 张三 sshpass123                       # 再创建 SSH 账号
  myhi ssh list                                      # 查看所有 SSH 账号

员工使用 VS Code Remote-SSH 连接后打开 ~/project 即可开发。
每个用户只能访问自己的项目目录，无法查看其他用户的文件。
`);
  }

} else if (cmd === 'kick') {
  // 踢出会话中的用户
  const { createRequire } = await import('module');
  const require = createRequire(import.meta.url);
  const { io } = require('socket.io-client');
  const { createInterface } = await import('readline');

  const SERVER = process.env.MYHI_SERVER || 'http://localhost:12300';
  let token;
  try {
    token = readFileSync(join(configDir, 'token'), 'utf8').trim();
  } catch {
    console.log('[myhi] 未找到 token，请先启动服务器');
    process.exit(1);
  }

  const socket = io(SERVER, { auth: { token }, reconnection: false });

  socket.on('connect_error', (err) => {
    console.log(`[myhi] 连接失败: ${err.message}`);
    process.exit(1);
  });

  socket.on('connect', () => {
    // 获取所有会话
    socket.emit('sessions', null, (sessions) => {
      // sessions 事件可能不存在，用 HTTP 回退
    });

    // 通过 HTTP 获取会话列表
    fetch(`${SERVER}/api/sessions?token=${token}`)
      .then(r => r.json())
      .then(async (sessions) => {
        const alive = sessions.filter(s => s.alive);
        if (alive.length === 0) {
          console.log('[myhi] 没有活跃的会话');
          socket.disconnect();
          process.exit(0);
        }

        // 收集所有会话的在线用户
        const allViewers = [];
        for (const session of alive) {
          const result = await new Promise(resolve => {
            socket.emit('join', session.id);
            socket.emit('list-viewers', { sessionId: session.id }, resolve);
          });
          if (result.ok) {
            for (const v of result.viewers) {
              allViewers.push({ ...v, sessionId: session.id, sessionTitle: session.title });
            }
          }
        }

        if (allViewers.length === 0) {
          console.log('[myhi] 没有在线用户');
          socket.disconnect();
          process.exit(0);
        }

        // 去重（同一个 socket 可能只在一个会话中）
        const unique = [...new Map(allViewers.map(v => [v.socketId, v])).values()];

        console.log('\n  在线用户：');
        console.log('  ────────────────────────────────────────');
        unique.forEach((v, i) => {
          const ctrl = v.isController ? ' [控制中]' : '';
          console.log(`  [${i + 1}] ${v.userName} (${v.role})${ctrl}  会话: ${v.sessionTitle}`);
        });
        console.log();

        const rl = createInterface({ input: process.stdin, output: process.stdout });
        rl.question('  输入序号踢出用户（0 取消）: ', (answer) => {
          rl.close();
          const idx = parseInt(answer, 10);
          if (!idx || idx < 1 || idx > unique.length) {
            console.log('[myhi] 已取消');
            socket.disconnect();
            process.exit(0);
          }
          const target = unique[idx - 1];
          socket.emit('kick-user', { socketId: target.socketId, sessionId: target.sessionId }, (res) => {
            if (res.ok) {
              console.log(`[myhi] 已踢出用户 "${res.name}"`);
            } else {
              console.log(`[myhi] 踢出失败: ${res.error}`);
            }
            socket.disconnect();
            process.exit(0);
          });
        });
      })
      .catch((err) => {
        console.log(`[myhi] 获取会话失败: ${err.message}`);
        socket.disconnect();
        process.exit(1);
      });
  });

} else if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
  const isWin = process.platform === 'win32';
  const isLinux = process.platform === 'linux';
  const isMac = process.platform === 'darwin';
  const platform = isWin ? 'Windows' : isMac ? 'macOS' : 'Linux';
  const configPath = isWin ? '%USERPROFILE%\\.myhi\\' : '~/.myhi/';
  const sep = isWin ? '\\' : '/';

  let help = `
myhi — 基于 Web 的终端共享工具 (${platform})
通过局域网或 Tailscale 在手机/平板上控制电脑终端，无需中继服务器。

启动服务：
  myhi                 前台启动服务器
  myhi start           前台启动服务器
  myhi -p <port>       指定监听端口（默认 12300）
  myhi -d              后台启动（日志写入 ${configPath}daemon.log）
  myhi http            切为纯 HTTP（无 TLS）并重启，持久生效（同 --http）
  myhi https           切回 HTTPS（默认）并重启（同 --https）
                       也可在网页 设置 › 服务 › 访问协议 里点选
  myhi stop            停止后台服务器
  myhi restart         重启后台服务器
  myhi status          查看运行状态
  myhi log [N]         查看后台日志（最后 N 行，默认 50）
`;

  if (isLinux) {
    help += `
系统服务（systemd）：
  sudo myhi service install     安装为系统服务（开机自启）
  sudo myhi service uninstall   卸载系统服务
  myhi service status           查看服务状态

  提示: 使用 systemd 管理时，不要混用 myhi -d / myhi stop
        统一用 systemctl start/stop/restart myhi
`;
  }

  help += `
用户管理：
  myhi user list                      列出所有用户
  myhi user add <密码> <名称> <目录>  添加用户
  myhi user remove <密码>             删除用户
  myhi exclusive on                   开启独占模式（一次只能一个账号）
  myhi exclusive off                  关闭独占模式（多人同时使用，默认）

分身（实验）：
  myhi twin init [--name 名字]        创建 ~/.myhi/twin/ 跨项目全局记忆（不建 = 行为不变）
  myhi twin status                    查看分身状态
  myhi twin list / add / run          分身定时任务（myhi server 常驻执行，错过自动补跑；myhi twin help 看详细）
  myhi twin channels / push           推送通道（企业微信自建应用 / 本机脚本 / myhi 网页）
  myhi twin gate [test "命令"]        审批闸门：分身做危险操作前先等你批准
  myhi twin connectors / query        只读连接器（外部系统取数）
  myhi twin check                     提交前检查仓库里有没有混入分身文件 / 密钥
`;

  if (!isWin) {
    help += `
SSH 开发：
  myhi ssh add <用户名> [密码]    为 myhi 用户创建 SSH 账号
  myhi ssh list                   列出所有 SSH 账号
  myhi ssh remove <用户名>        删除 SSH 账号
`;
  }

  help += `
远程连接：
  myhi attach                        交互式选择会话并附加
  myhi attach <id>                   直接附加到指定会话
  myhi attach --new                  创建新会话并附加
  myhi attach --password <密码>      用指定用户身份连接
  myhi kick                          踢出在线用户

快捷键（attach 模式）：
  Ctrl+]               分离终端（退出但不关闭会话）

选项：
  -p, --port <port>    监听端口（默认 12300）

环境变量：
  PORT                 监听端口（默认 12300）
  HOST                 监听地址（默认 0.0.0.0）
  MYHI_AUTO_ATTACH     启动时自动创建会话（默认 1，设 0 关闭）
  MYHI_CWD             会话工作目录（默认当前目录）
  MYHI_SERVER          attach 连接的服务器地址（默认 http://localhost:12300）

配置目录：${configPath}
  token                认证令牌（自动生成）
  password             登录密码（自动生成，可手动修改）
  users.json           独占用户配置
  roles.json           多用户角色配置（可选）
  sessions.json        会话持久化数据
  daemon.pid           后台进程 PID
  daemon.log           后台运行日志

示例：`;

  if (isWin) {
    help += `
  myhi                                # 启动后扫描二维码即可在手机上操作
  myhi -p 8080                        # 指定 8080 端口启动
  myhi -p 8080 -d                     # 8080 端口后台启动
  set MYHI_CWD=D:\\project && myhi     # 指定工作目录
  myhi attach                         # 从另一台机器连接
  myhi user add 1234 张三 D:\\project  # 添加用户`;
  } else if (isLinux) {
    help += `
  myhi                                # 启动后扫描二维码即可在手机上操作
  myhi -p 8080                        # 指定 8080 端口启动
  sudo myhi service install           # 安装为系统服务（推荐）
  MYHI_CWD=/project myhi              # 指定工作目录
  myhi attach                         # 从另一台机器连接
  myhi user add 1234 张三 /home/me   # 添加用户`;
  } else {
    help += `
  myhi                                # 启动后扫描二维码即可在手机上操作
  myhi -p 8080                        # 指定 8080 端口启动
  myhi -p 8080 -d                     # 8080 端口后台启动
  MYHI_CWD=/project myhi              # 指定工作目录
  myhi attach                         # 从另一台机器连接
  myhi user add 1234 张三 /Users/dev  # 添加用户`;
  }

  console.log(help + '\n');

} else if (cmd === 'service') {
  // systemd service 管理
  const subCmd = args[1] || 'install';
  const { execSync: ex } = await import('child_process');

  if (process.platform !== 'linux') {
    console.log('[myhi] service 命令仅支持 Linux (systemd)');
    process.exit(1);
  }

  // 找到 myhi 可执行文件路径
  let myhiBin;
  try { myhiBin = ex('which myhi', { encoding: 'utf8' }).trim(); } catch { myhiBin = '/usr/local/bin/myhi'; }

  // sudo 运行时用 SUDO_USER 获取真实用户
  const user = process.env.SUDO_USER || process.env.USER || 'root';
  let home;
  if (process.env.SUDO_USER) {
    // sudo 时 homedir() 返回 root 的 home，需要查真实用户的 home
    try { home = ex(`getent passwd ${process.env.SUDO_USER}`, { encoding: 'utf8' }).trim().split(':')[5]; } catch { home = `/home/${process.env.SUDO_USER}`; }
  } else {
    home = homedir();
  }
  const cwd = process.env.MYHI_CWD || (process.env.SUDO_USER ? home : process.cwd());
  const port = process.env.PORT || '12300';
  const serviceFile = '/etc/systemd/system/myhi.service';
  // 代理地址（可能带账号密码）、网关地址和 API Key 写进只有 root 能读的环境文件；unit 文件是 0644，谁都能读
  const envFile = '/etc/myhi/myhi.env';
  const ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY'];

  // 找到 node 和 daemon.js 的路径，用 Type=simple 直接前台运行 daemon
  let nodeBin;
  try { nodeBin = ex('which node', { encoding: 'utf8' }).trim(); } catch { nodeBin = '/usr/bin/node'; }
  // myhi bin 可能是 symlink，解析真实路径后找到同目录的 daemon.js
  let realMyhiBin;
  try { realMyhiBin = ex(`readlink -f ${myhiBin}`, { encoding: 'utf8' }).trim(); } catch { realMyhiBin = myhiBin; }
  const daemonScript = join(dirname(realMyhiBin), 'daemon.js');

  const unitContent = `[Unit]
Description=myhi - Web Terminal Sharing
After=network.target

[Service]
Type=simple
ExecStart=${nodeBin} ${daemonScript}
ExecStop=${myhiBin} stop
WorkingDirectory=${cwd}
Restart=on-failure
RestartSec=10
User=${user}
Environment=PORT=${port}
Environment=HOME=${home}
EnvironmentFile=-${envFile}

[Install]
WantedBy=multi-user.target
`;

  // 网页升级助手（见 bin/install-check.js UPGRADE_HELPER）：服务用户写不了 myhi 的安装目录时（root 装的），
  // 网页升级经 sudo -n 跑这个 root 所有、参数只认 official / mirror 的脚本。svcUser 为空时取服务文件里的 User=
  async function installUpgradeHelper(svcUser) {
    const ic = await import('./install-check.js');
    if (process.getuid?.() !== 0) { console.log('[myhi] 需要 root 权限：sudo myhi service upgrade-helper'); return false; }
    if (!svcUser) { try { svcUser = readFileSync(serviceFile, 'utf8').match(/^User=(\S+)$/m)?.[1]; } catch {} }
    if (!svcUser || !/^[a-z_][a-z0-9_-]*\$?$/i.test(svcUser)) { console.log('[myhi] 没找到 myhi 服务的运行用户（先 sudo myhi service install）'); return false; }
    if (svcUser === 'root') { console.log('[myhi] 服务以 root 运行，网页升级不需要升级助手'); return true; }
    const pkgRoot = join(__dirname, '..');
    const prefix = ic.globalPrefixOf(pkgRoot);
    if (!prefix) { console.log('[myhi] 认不出 myhi 的全局安装目录（' + pkgRoot + '），不装升级助手'); return false; }
    const localNpm = join(dirname(process.execPath), 'npm');
    let npm = existsSync(localNpm) ? localNpm : '';
    if (!npm) { try { npm = ex('command -v npm', { encoding: 'utf8', shell: '/bin/sh' }).trim(); } catch {} }
    if (!npm) { console.log('[myhi] 找不到 npm，不装升级助手'); return false; }
    mkdirSync(dirname(ic.UPGRADE_HELPER), { recursive: true });
    writeFileSync(ic.UPGRADE_HELPER, ic.upgradeHelperScript({ npm, prefix }), { mode: 0o755 });
    chmodSync(ic.UPGRADE_HELPER, 0o755);
    try { ex(`chown root:root ${ic.UPGRADE_HELPER}`); } catch {}
    // sudoers：逐字放行两条命令，不带通配符；先写临时文件用 visudo 校验——坏的 sudoers 会让整台机器的 sudo 失灵
    const rules = `# myhi: allow ${svcUser} to upgrade myhi from the web page (fixed args only)
` +
      `${svcUser} ALL=(root) NOPASSWD: ${ic.UPGRADE_HELPER} official
${svcUser} ALL=(root) NOPASSWD: ${ic.UPGRADE_HELPER} mirror
`;
    const tmp = ic.UPGRADE_SUDOERS + '.tmp';
    try {
      mkdirSync(dirname(ic.UPGRADE_SUDOERS), { recursive: true });
      writeFileSync(tmp, rules, { mode: 0o440 });
      let checked = false;
      try { ex(`visudo -cf ${tmp}`, { stdio: 'pipe' }); checked = true; } catch (e) { if (e.status !== 127 && !/not found/.test(String(e.stderr || ''))) throw new Error('visudo 校验没通过'); }
      ex(`mv -f ${tmp} ${ic.UPGRADE_SUDOERS}`);
      console.log(`[myhi] 已装好网页升级助手：${ic.UPGRADE_HELPER}（装回 ${prefix}），sudoers：${ic.UPGRADE_SUDOERS}${checked ? '' : '（没有 visudo，未校验）'}`);
    } catch (e) {
      try { unlinkSync(tmp); } catch {}
      console.log('[myhi] 写 sudoers 失败：' + e.message);
      return false;
    }
    let hasSudo = false; try { ex('command -v sudo', { stdio: 'pipe', shell: '/bin/sh' }); hasSudo = true; } catch {}
    if (!hasSudo) console.log('[myhi] ⚠ 这台机器没装 sudo，网页升级用不了助手：apt install sudo（或 dnf / apk 对应命令）');
    return true;
  }

  if (subCmd === 'upgrade-helper') {
    process.exit((await installUpgradeHelper(args[2] || '')) ? 0 : 1);
  }

  if (subCmd === 'install') {
    try {
      writeFileSync(serviceFile, unitContent);
      const envLines = ENV_KEYS.filter((k) => process.env[k] && !/[\r\n]/.test(process.env[k])).map((k) => `${k}=${process.env[k]}`);
      mkdirSync(dirname(envFile), { recursive: true, mode: 0o700 });
      writeFileSync(envFile, envLines.join('\n') + '\n', { mode: 0o600 });
      chmodSync(envFile, 0o600);
    } catch (e) {
      if (e.code === 'EACCES') {
        console.log('[myhi] 需要 root 权限，请使用: sudo myhi service install');
        process.exit(1);
      }
      throw e;
    }
    console.log(`[myhi] 已创建 ${serviceFile}`);
    console.log(`  User: ${user}`);
    console.log(`  Port: ${port}`);
    console.log(`  WorkingDirectory: ${cwd}`);
    console.log(`  ExecStart: ${myhiBin} -d`);

    // 配置 sudoers 让服务用户可以自升级和重启
    if (user !== 'root') {
      const sudoersFile = `/etc/sudoers.d/myhi-${user}`;
      // 只放行参数写死的重启 / 停止。以前还有一条 `npm install -g @wendongfly/myhi*`：sudoers 里的 * 能匹配空格，
      // 追加任意包 / 本地 tarball 就以 root 跑它的安装脚本 → 有终端的人都能提权。网页升级早就不走 sudo npm，故删掉
      const sudoersContent = `# myhi: allow ${user} to restart / stop the service\n${user} ALL=(ALL) NOPASSWD: /usr/bin/systemctl restart myhi.service\n${user} ALL=(ALL) NOPASSWD: /usr/bin/systemctl stop myhi.service\n`;
      try {
        writeFileSync(sudoersFile, sudoersContent, { mode: 0o440 });
        console.log(`[myhi] 已配置 sudoers: ${sudoersFile}`);
      } catch {
        console.log(`[myhi] 提示: 如需网页上重启服务，请手动配置 sudoers:`);
        console.log(`  echo '${user} ALL=(ALL) NOPASSWD: /usr/bin/systemctl restart myhi.service' | sudo tee ${sudoersFile}`);
      }
      // 服务用户写不了 myhi 安装目录（root 装在 /usr 下）：装升级助手，网页一键升级才能用
      try {
        const ic = await import('./install-check.js');
        const prefix = ic.globalPrefixOf(join(__dirname, '..'));
        let writable = true;
        if (prefix) { try { ex(`runuser -u ${user} -- test -w ${JSON.stringify(join(prefix, 'bin'))} -a -w ${JSON.stringify(join(prefix, 'lib', 'node_modules', '@wendongfly'))}`, { stdio: 'pipe' }); } catch { writable = false; } }
        if (!writable) await installUpgradeHelper(user);
      } catch (e) { console.log('[myhi] 升级助手没装上：' + e.message + '（之后可 sudo myhi service upgrade-helper）'); }
    }

    console.log('');
    try {
      ex('systemctl daemon-reload', { stdio: 'inherit' });
      ex('systemctl enable myhi.service', { stdio: 'inherit' });
      ex('systemctl start myhi.service', { stdio: 'inherit' });
      console.log('');
      console.log('[myhi] 服务已启动并设为开机自启');
      console.log('  查看状态: systemctl status myhi.service');
      console.log('  查看日志: journalctl -u myhi -f');
      console.log('  停止服务: sudo systemctl stop myhi.service');
      console.log('  Web 端升级: 会话页 ⬆ 按钮一键升级');
    } catch (e) {
      console.log('[myhi] systemctl 执行失败，请手动运行:');
      console.log('  sudo systemctl daemon-reload');
      console.log('  sudo systemctl enable myhi.service');
      console.log('  sudo systemctl start myhi.service');
    }

  } else if (subCmd === 'uninstall' || subCmd === 'remove') {
    try {
      ex('systemctl stop myhi.service', { stdio: 'pipe' });
      ex('systemctl disable myhi.service', { stdio: 'pipe' });
    } catch {}
    // 服务实际以哪个用户运行，以服务文件里的 User= 为准：安装器用 root 运行时会把服务装成另建的普通用户（默认 myhi），
    // 这时用 root 卸载，按当前用户算出来的是 myhi-root，真正的 sudoers 文件会残留
    let svcUser = user;
    try { const m = readFileSync(serviceFile, 'utf8').match(/^User=(\S+)$/m); if (m && /^[a-z_][a-z0-9_-]*\$?$/i.test(m[1])) svcUser = m[1]; } catch {}
    try {
      unlinkSync(serviceFile);
      // 清理 sudoers 与环境文件
      try { unlinkSync(`/etc/sudoers.d/myhi-${svcUser}`); } catch {}
      if (svcUser !== user) { try { unlinkSync(`/etc/sudoers.d/myhi-${user}`); } catch {} }
      try { unlinkSync(envFile); } catch {}
      try { unlinkSync('/etc/sudoers.d/myhi-upgrade'); } catch {}
      try { unlinkSync('/usr/local/sbin/myhi-upgrade'); } catch {}
      ex('systemctl daemon-reload', { stdio: 'pipe' });
      console.log('[myhi] 已卸载 systemd 服务');
    } catch (e) {
      if (e.code === 'EACCES') {
        console.log('[myhi] 需要 root 权限，请使用: sudo myhi service uninstall');
      } else if (e.code === 'ENOENT') {
        console.log('[myhi] 服务文件不存在');
      } else {
        console.log('[myhi] 卸载失败:', e.message);
      }
    }

  } else if (subCmd === 'status') {
    try {
      ex('systemctl status myhi.service', { stdio: 'inherit' });
    } catch {}

  } else {
    console.log('用法: myhi service [install|uninstall|status|upgrade-helper]');
  }
  process.exit(0);

} else if (cmd === '-d' || cmd === '--daemon' || cmd === 'daemon') {
  startDaemon();
  process.exit(0);

} else {
  // 默认 / 'start'：前台运行
  await import('../dist/index.js');
}
