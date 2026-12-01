// ---------------------------------------------------------------------------
// 分身层（Twin）· M1 全局记忆
//
//   Claude Code 的记忆按项目路径分桶（~/.claude/projects/<路径>/memory/），换个项目会话
//   就不认识「我是谁、台账几项待办」。分身层在 ~/.myhi/twin/ 放一份**跨项目**的个人记忆，
//   myhi 每次拉起 claude 时把它的 MEMORY.md 索引 + 写入路由规则拼进系统提示；正文由 AI 按需 Read。
//
//   目录（`myhi twin init` 建）：
//     twin.json   分身清单（身份 / 开关 / 谁能用；不含密钥）
//     memory/     全局记忆：MEMORY.md 索引 + frontmatter 单文件（格式同 Claude Code 记忆，加 scope: twin）
//     ledger/     台账类结构化文档（跨项目共享事实源）
//
//   兼容：没有 ~/.myhi/twin/ = 现状，零感知。
//   隐私：分身记忆是机主个人的（可能含管理台账 / 人事判断）。myhi 可能多人共用一台机器，只注入机主的会话
//         （主口令登录 / 单用户模式下唯一的账号）；别的 myhi 账号要用得在 twin.json 的 users 里点名（见 isTwinOwner）。
//   ⚠️ 本文件只放通用引擎；公司 / 业务系统相关的东西（连接器、推送凭证）一律放本机插件，不进仓库。
// ---------------------------------------------------------------------------

import { homedir } from 'os';
import { join } from 'path';
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync, chmodSync, renameSync } from 'fs';

/** 同 secrets.js 的 normCwd：密钥库里项目级密钥的键（正斜杠、去尾斜杠、小写） */
export function normalizeTwinCwd(cwd) { return String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(); }

export function twinDir() { return process.env.MYHI_TWIN_DIR || join(homedir(), '.myhi', 'twin'); }
export const twinPaths = () => {
  const d = twinDir();
  return { dir: d, conf: join(d, 'twin.json'), memory: join(d, 'memory'), index: join(d, 'memory', 'MEMORY.md'), ledger: join(d, 'ledger') };
};

// 索引注入上限（字符）：约 300~500 token。系统提示在 Windows 要走 cmd 命令行（总长 8191 上限），不能放开
const DEFAULT_MAX_CHARS = 1500;

export function twinExists() { return existsSync(twinPaths().dir); }

export function loadTwinConfig() {
  const p = twinPaths();
  if (!existsSync(p.dir)) return null;
  try {
    const raw = readFileSync(p.conf, 'utf8').replace(/^﻿/, '');   // 记事本存的会带 BOM
    const c = JSON.parse(raw);
    return c && typeof c === 'object' ? c : {};
  } catch { return {}; }   // 目录在但 twin.json 缺 / 坏：按默认值启用
}

// myhi 的账号（~/.myhi/users.json）：0～1 个账号 = 单用户，那个账号就是机主（同 roles.js 的约定）
function accountNames() {
  try {
    const u = JSON.parse(readFileSync(join(homedir(), '.myhi', 'users.json'), 'utf8').replace(/^\uFEFF/, ''));
    return Object.values(u?.users || {}).map((x) => x?.name).filter(Boolean);
  } catch { return []; }
}
const MAIN_PW_NAME = '管理员';   // 主口令 / 启动 token 登录时 server 给的身份名

/**
 * 这个会话 owner 是不是机主本人（能用分身）：
 *   无归属 / 主口令（管理员）会话；单用户模式下唯一的那个账号；twin.json users 里点名的账号。
 *   多用户时别的账号一律不行——分身记忆里有管理台账 / 人事判断，不能漏进同事的会话。
 */
export function isTwinOwner(owner, conf = loadTwinConfig()) {
  conf = conf || {};   // 还没建分身也要能判断「是不是机主」（网页上一键开启要用）；是否启用由 twinAllowed 另判
  const accounts = accountNames();
  if (!owner) return true;
  if (owner === MAIN_PW_NAME && !accounts.includes(MAIN_PW_NAME)) return true;
  if (accounts.length === 1 && accounts[0] === owner) return true;
  return Array.isArray(conf.users) && conf.users.includes(owner);
}

/** 记忆注入开关 + 机主判断 */
export function twinAllowed(owner, conf = loadTwinConfig()) {
  if (!conf) return false;
  if (conf.enabled === false || conf.memory?.inject === false) return false;
  return isTwinOwner(owner, conf);
}

/** 分身会话记在谁名下：单用户 = 那个账号（列表里看得到）；否则记在「管理员」名下（成员看不到，管理员可见） */
export function twinOwnerName() {
  const accounts = accountNames();
  return accounts.length === 1 ? accounts[0] : MAIN_PW_NAME;
}

// 索引按 mtime 缓存：每次 spawn 都读，没必要每次碰盘解析
let _idxCache = { mtime: 0, size: -1, text: '' };
function readIndex(file) {
  let st;
  try { st = statSync(file); } catch { return ''; }
  if (st.mtimeMs === _idxCache.mtime && st.size === _idxCache.size) return _idxCache.text;
  let text = '';
  try { text = readFileSync(file, 'utf8').replace(/^﻿/, '').trim(); } catch {}
  _idxCache = { mtime: st.mtimeMs, size: st.size, text };
  return text;
}

/**
 * 拼给 claude 的分身记忆提示（没启用返回 ''）。
 * 注意调用方会把换行拍平成空格（Windows cmd 限制），所以条目之间用「；」这类可读的分隔也行，这里保持行格式。
 */
export function twinMemoryPrompt(owner) {
  const conf = loadTwinConfig();
  if (!twinAllowed(owner, conf)) return '';
  const p = twinPaths();
  const max = Math.max(200, Math.min(4000, Number(conf.memory?.maxChars) || DEFAULT_MAX_CHARS));
  let idx = readIndex(p.index);
  let cut = false;
  if (idx.length > max) {
    // 按行截，别把一条记忆切一半
    const lines = idx.split(/\r?\n/);
    let out = '';
    for (const l of lines) { if ((out + l).length + 1 > max) break; out += (out ? '\n' : '') + l; }
    idx = out; cut = true;
  }
  const who = conf.identity?.name ? `（主人：${String(conf.identity.name).slice(0, 40)}）` : '';
  return [
    `分身全局记忆${who}：除了本项目的记忆，你还有一份跨项目的个人全局记忆，目录 ${p.memory}（台账在 ${p.ledger}）。`,
    '写入路由：用户身份 / 偏好、跨项目事实、管理台账、外部系统配方 → 写全局记忆目录（文件格式同项目记忆，frontmatter 加 scope: twin，并在它的 MEMORY.md 加一行索引）；',
    '项目技术细节 → 照旧写项目记忆；拿不准写全局（宁多勿丢）。全局与项目记忆同名时两条都保留，以项目记忆为先。',
    '全局记忆正文按需用 Read 读取，不要一次全读。分身记忆只属于主人本人，不要写进项目仓库、代码或提交。',
    idx
      ? `全局记忆索引（MEMORY.md${cut ? '，已截断，完整版直接读该文件' : ''}）：\n${idx}`
      : '全局记忆索引目前为空。',
  ].join('\n');
}

/** `myhi twin init`：建目录 + 骨架（已存在的文件不覆盖） */
export function initTwin({ name } = {}) {
  const p = twinPaths();
  const made = [];
  for (const d of [p.dir, p.memory, p.ledger]) {
    if (!existsSync(d)) { mkdirSync(d, { recursive: true, mode: 0o700 }); made.push(d); }
  }
  try { chmodSync(p.dir, 0o700); } catch {}
  if (!existsSync(p.conf)) {
    const conf = {
      version: 1,
      enabled: true,
      identity: { name: name || '' },
      memory: { inject: true, maxChars: DEFAULT_MAX_CHARS },
      channels: {},   // 推送通道（见 myhi twin help）；内置 web 不用写
      gates: { enabled: true, scope: 'twin', timeoutMin: 10, notify: [], rules: [], allow: [] },   // 审批闸门（见 myhi twin gate）
      users: [],   // 除机主（主口令 / 单用户模式的唯一账号）外，还允许哪些 myhi 账号用分身
    };
    writeFileSync(p.conf, JSON.stringify(conf, null, 2) + '\n', { mode: 0o600 });
    made.push(p.conf);
  }
  if (!existsSync(p.index)) {
    writeFileSync(p.index, '', { mode: 0o600 });
    made.push(p.index);
  }
  return { paths: p, made };
}

export function twinStatus() {
  const p = twinPaths();
  if (!existsSync(p.dir)) return { exists: false, paths: p };
  const conf = loadTwinConfig();
  const idx = readIndex(p.index);
  const entries = idx ? idx.split(/\r?\n/).filter((l) => /^\s*[-*]\s/.test(l)).length : 0;
  return {
    exists: true, paths: p, conf,
    enabled: conf.enabled !== false && conf.memory?.inject !== false,
    indexChars: idx.length, entries,
    maxChars: Number(conf.memory?.maxChars) || DEFAULT_MAX_CHARS,
  };
}

// ---------------------------------------------------------------------------
// M2 · twin 级定时任务
//
//   scheduled.json        任务清单（用户 / CLI 写；server 只读）：
//     { "tasks": [ { "id": "weekly-brief", "name": "周简报", "cron": "3 9 * * 1", "prompt": "生成本周管理简报",
//                    "cwd": "可选，默认分身目录", "enabled": true, "catchUp": true, "maxLateHours": 72,
//                    "timeoutMin": 30, "fresh": false, "push": ["me"], "pushOn": "always" } ] }
//     push：跑完把结果推到哪些通道（见 twin-channels.js）；pushOn：always / ok（只推成功）/ error（只推失败）
//     一次性任务用 "at": "2026-12-01T09:00:00+08:00" 代替 cron。
//   scheduled-state.json  运行状态（server 独占写）：lastFiredFor / lastRunAt / lastStatus / sessionId
//   runs.jsonl            运行日志（一行一次）；runs/<任务id>/<时间>.md 每次的完整产出
//   .run/<任务id>         「立即运行」请求标记：CLI 不用认证，丢个文件，server 下一跳拣走
//
//   cron 是标准 5 段（分 时 日 月 周，本机时区）：* / 列表 1,3 / 范围 1-5 / 步长 */15、1-10/2；
//   周 0 和 7 都是周日；日和周都限定时按 cron 惯例取「或」。
//   和 Claude Code 自带 cron 的区别：常驻在 myhi server 里，不依赖哪个会话开着；recurring 不过期；错过的补跑一次。
// ---------------------------------------------------------------------------

export const schedPaths = () => {
  const d = twinDir();
  return { conf: join(d, 'scheduled.json'), state: join(d, 'scheduled-state.json'), runs: join(d, 'runs.jsonl'), runDir: join(d, 'runs'), reqDir: join(d, '.run'), pushDir: join(d, '.push') };
};

const CRON_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const DOWS = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

/** 解析 5 段 cron → { sets: [Set×5], domAny, dowAny }；格式错抛 Error（中文说明） */
export function parseCron(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron 要 5 段（分 时 日 月 周），收到 ${parts.length} 段：${expr}`);
  const sets = parts.map((part, i) => {
    const [lo, hi] = CRON_RANGES[i];
    const names = i === 3 ? MONTHS : i === 4 ? DOWS : null;
    const num = (t) => {
      const v = names && names[t.toLowerCase()] !== undefined ? names[t.toLowerCase()] : Number(t);
      if (!Number.isInteger(v) || v < lo || v > hi) throw new Error(`cron 第 ${i + 1} 段「${part}」超出范围 ${lo}-${hi}`);
      return v;
    };
    const set = new Set();
    for (const item of part.split(',')) {
      const m = item.match(/^(\*|[^/-]+(?:-[^/]+)?)(?:\/(\d+))?$/);
      if (!m) throw new Error(`cron 第 ${i + 1} 段「${part}」看不懂`);
      const step = m[2] ? Number(m[2]) : 1;
      if (!step) throw new Error(`cron 第 ${i + 1} 段步长不能是 0`);
      let a, b;
      if (m[1] === '*') { a = lo; b = hi; }
      else if (m[1].includes('-')) { const [x, y] = m[1].split('-'); a = num(x); b = num(y); if (a > b) throw new Error(`cron 第 ${i + 1} 段范围倒了：${m[1]}`); }
      else { a = num(m[1]); b = m[2] ? hi : a; }
      for (let v = a; v <= b; v += step) set.add(i === 4 && v === 7 ? 0 : v);
    }
    return set;
  });
  return { sets, domAny: parts[2] === '*', dowAny: parts[4] === '*' };
}

function cronMatch(c, d) {
  const [mi, h, dom, mon, dow] = c.sets;
  if (!mi.has(d.getMinutes()) || !h.has(d.getHours()) || !mon.has(d.getMonth() + 1)) return false;
  const a = dom.has(d.getDate()), b = dow.has(d.getDay());
  if (c.domAny || c.dowAny) return a && b;   // 有一边是 * 时那一边恒真，等价于只看另一边
  return a || b;
}

const MIN = 60_000;
const SCAN_LIMIT = 366 * 24 * 60;   // 最多往前 / 往后找一年（按分钟），写错成 2 月 30 日之类找不到就返回 null

/** from 之后（不含）的下一次触发时间 */
export function cronNext(expr, from = new Date()) {
  const c = typeof expr === 'string' ? parseCron(expr) : expr;
  const d = new Date(Math.floor(from.getTime() / MIN) * MIN + MIN);
  for (let i = 0; i < SCAN_LIMIT; i++, d.setTime(d.getTime() + MIN)) if (cronMatch(c, d)) return new Date(d);
  return null;
}
/** at 及之前（含）最近一次应触发的时间 */
export function cronPrev(expr, at = new Date()) {
  const c = typeof expr === 'string' ? parseCron(expr) : expr;
  const d = new Date(Math.floor(at.getTime() / MIN) * MIN);
  for (let i = 0; i < SCAN_LIMIT; i++, d.setTime(d.getTime() - MIN)) if (cronMatch(c, d)) return new Date(d);
  return null;
}

const TASK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/i;

/** 校验并补默认值；不合格返回 { error } */
export function normalizeTask(t) {
  if (!t || typeof t !== 'object') return { error: '任务不是对象' };
  const id = String(t.id || '').trim();
  if (!TASK_ID_RE.test(id)) return { error: `任务 id「${id}」只能用字母数字 - _（≤48 位）` };
  const prompt = typeof t.prompt === 'string' ? t.prompt.trim() : '';
  if (!prompt) return { error: `任务 ${id} 没有 prompt` };
  const out = {
    id, name: String(t.name || id).slice(0, 60), prompt,
    cwd: typeof t.cwd === 'string' && t.cwd.trim() ? t.cwd.trim() : twinDir(),
    enabled: t.enabled !== false, catchUp: t.catchUp !== false,
    maxLateHours: Number(t.maxLateHours) > 0 ? Number(t.maxLateHours) : 72,
    timeoutMin: Math.min(240, Math.max(1, Number(t.timeoutMin) || 30)),
    fresh: t.fresh === true,
    model: typeof t.model === 'string' && t.model.trim() ? t.model.trim() : null,
    createdAt: t.createdAt && !isNaN(new Date(t.createdAt)) ? new Date(t.createdAt).toISOString() : null,
    // 跑完推到哪些通道（twin.json channels 里的名字；web 内置且总会落进分身会话，不用写）；什么时候推
    push: (Array.isArray(t.push) ? t.push : typeof t.push === 'string' ? t.push.split(',') : []).map((x) => String(x).trim()).filter((x) => x && x !== 'web'),
    pushOn: ['always', 'ok', 'error'].includes(t.pushOn) ? t.pushOn : 'always',
  };
  if (t.cron) {
    try { parseCron(t.cron); } catch (e) { return { error: `任务 ${id}：${e.message}` }; }
    out.cron = String(t.cron).trim();
  } else if (t.at) {
    const at = new Date(t.at);
    if (isNaN(at)) return { error: `任务 ${id} 的 at 不是有效时间：${t.at}` };
    out.at = at.toISOString();
  } else return { error: `任务 ${id} 要么写 cron（周期），要么写 at（一次性）` };
  return { task: out };
}

function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { return fallback; }
}
function writeJsonAtomic(file, data) {
  mkdirSync(twinDir(), { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
}

/** 读任务清单：{ tasks: [规范化后的], errors: [字符串] } */
export function loadTasks() {
  const raw = readJson(schedPaths().conf, { tasks: [] });
  const tasks = [], errors = [], seen = new Set();
  for (const t of Array.isArray(raw?.tasks) ? raw.tasks : []) {
    const r = normalizeTask(t);
    if (r.error) { errors.push(r.error); continue; }
    if (seen.has(r.task.id)) { errors.push(`任务 id 重复：${r.task.id}`); continue; }
    seen.add(r.task.id); tasks.push(r.task);
  }
  return { tasks, errors };
}
/** CLI 用：保存原始清单（保留用户写的字段，不写入默认值） */
export function loadRawTasks() { const r = readJson(schedPaths().conf, { tasks: [] }); return Array.isArray(r?.tasks) ? r.tasks : []; }
export function saveRawTasks(tasks) { writeJsonAtomic(schedPaths().conf, { tasks }); }

export function loadSchedState() { const s = readJson(schedPaths().state, {}); return s && typeof s === 'object' ? s : {}; }
export function saveSchedState(s) { writeJsonAtomic(schedPaths().state, s); }

/**
 * 这一刻该不该跑：返回 { due: false } 或 { due: true, scheduledFor: Date, late: 迟到毫秒 }。
 * 周期任务：最近一次应触发时间 > 上次已触发时间 就算到点；迟到超过 maxLateHours（或关了 catchUp 且迟到 >2 分钟）就跳过这一次。
 * 一次性任务：at 已到且没跑过。
 * created：任务第一次被 server 看到的时间——新加的周期任务不会把「刚过去的那一次」当成错过而立刻补跑。
 */
export function dueCheck(task, st = {}, now = new Date()) {
  let sched;
  if (task.cron) {
    sched = cronPrev(task.cron, now);
    if (!sched) return { due: false };
    const last = st.lastFiredFor ? new Date(st.lastFiredFor) : (st.created ? new Date(st.created) : now);
    if (sched <= last) return { due: false };
  } else {
    if (st.lastFiredFor) return { due: false };
    sched = new Date(task.at);
    if (sched > now) return { due: false };
  }
  const late = now - sched;
  const graceMs = 2 * MIN;
  if (late > graceMs && (!task.catchUp || late > task.maxLateHours * 3600_000)) return { due: false, skip: true, scheduledFor: sched, late };
  return { due: true, scheduledFor: sched, late };
}

export function nextRunAt(task, st = {}, now = new Date()) {
  if (!task.enabled) return null;
  if (task.cron) return cronNext(task.cron, now);
  return st.lastFiredFor ? null : new Date(task.at);
}

/** CLI「立即运行」：丢一个请求标记，server 下一跳（≤15 秒）拣走 */
export function requestRun(id) {
  const { reqDir } = schedPaths();
  mkdirSync(reqDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(reqDir, id), String(Date.now()), { mode: 0o600 });
}

export function readRuns(limit = 50, taskId = null) {
  let lines = [];
  try { lines = readFileSync(schedPaths().runs, 'utf8').split('\n').filter(Boolean); } catch { return []; }
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    try { const r = JSON.parse(lines[i]); if (!taskId || r.task === taskId) out.push(r); } catch {}
  }
  return out;
}

/** CLI「测试推送」：丢请求文件给 server（命令 / 凭证都在 server 环境里跑），等它写回结果 */
export function requestPush(channel, text) {
  const { pushDir } = schedPaths();
  mkdirSync(pushDir, { recursive: true, mode: 0o700 });
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  writeFileSync(join(pushDir, id + '.req.json'), JSON.stringify({ channel, text }), { mode: 0o600 });
  return join(pushDir, id + '.res.json');
}

/** 改 twin.json：mutator 拿到当前配置（原样，保留用户手写的其它字段）就地修改；原子写 */
export function updateTwinConfig(mutator) {
  const p = twinPaths();
  if (!existsSync(p.dir)) throw new Error('还没有开启分身');
  let conf = {};
  try { conf = JSON.parse(readFileSync(p.conf, 'utf8').replace(/^\uFEFF/, '')) || {}; } catch {}
  mutator(conf);
  const tmp = p.conf + '.tmp';
  writeFileSync(tmp, JSON.stringify(conf, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, p.conf);
  return conf;
}
