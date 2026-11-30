// ---------------------------------------------------------------------------
// 分身层 · M5 连接器（Connector）—— 外部系统的只读访问封装
//
//   接口：{ name, readonly(强制), query(name|sql, params), health() }
//   位置：~/.myhi/twin/connectors/<名>/connector.json（本机）
//         ~/.myhi/twin/assets/connectors/<名>/connector.json（私有资产仓库的检出，见 twin-assets）
//         同名时本机的优先（方便临时覆盖），被盖掉的会在列表里标出来
//
//   connector.json：
//     { "name": "kpi-prod", "readonly": true, "type": "command", "dialect": "postgres",
//       "runner": "psql \"$KPI_RO_DSN\" -q -A -F, -v ON_ERROR_STOP=1",   // SQL 从 stdin 传入
//       "secrets": ["KPI_RO_DSN"],          // 只注入这几个（myhi 密钥库：全局 + 分身目录项目级）
//       "queries": { "weekly_brief": { "file": "sql/weekly_brief.sql", "desc": "…" } },
//       "health": "select 1", "adhoc": true, "timeoutSec": 120 }
//     { "name": "kpi-api", "readonly": true, "type": "http", "baseUrl": "https://…", "token": "KPI_TWIN_TOKEN",
//       "endpoints": { "score": { "path": "/api/v1/mobile/score-summary", "desc": "…" } }, "healthPath": "/healthz" }
//
//   只读三道防线（command / SQL）：
//     ① 必须声明 readonly: true，否则不注册
//     ② 执行前静态检查：去掉注释 / 字符串后不许出现写语句、SELECT INTO、setval、psql 元命令（\! 能跑 shell）等
//     ③ postgres 方言包一层 BEGIN READ ONLY … ROLLBACK：就算②被绕过，数据库自己拒绝写
//     再加上：库账号本身应是只读账号（连接器 README 里写明）
//   http 类型只发 GET，天然只读。
//   每次调用记审计 ~/.myhi/twin/connector-audit.jsonl（时间 / 连接器 / 查询名或 SQL 摘要 / 结果大小 / 耗时，不记结果内容）。
//
//   零依赖（只用 node 内置 + twin.js）：构建时原样拷到 dist，CLI 直接 import。
// ---------------------------------------------------------------------------

import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { request as httpRequest } from 'http';
import { request as httpsRequest } from 'https';
import { homedir } from 'os';
import { join, resolve, relative, isAbsolute, sep, basename } from 'path';
import { existsSync, readFileSync, readdirSync, statSync, appendFileSync, mkdirSync } from 'fs';
import { twinDir, normalizeTwinCwd } from './twin.js';

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/i;
const OUT_MAX = 5 * 1024 * 1024;


/** 结束整棵进程树：shell:true 时 child 只是外层 sh / cmd，直接 kill 会留下孤儿（实测：超时报了「已终止」，真正干活的进程还在跑） */
function killTree(child) {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');   // detached: true 时 child 是进程组组长
  } catch { try { child.kill('SIGKILL'); } catch {} }
}

export function connectorRoots() {
  const d = twinDir();
  return [{ dir: join(d, 'connectors'), source: '本机' }, { dir: join(d, 'assets', 'connectors'), source: '资产仓库' }];
}

// ── 密钥：只取声明过的名字。先看环境变量（AI 会话里 myhi 已按 Layer A 注入），再读密钥库文件 ──
function secretStore() {
  try {
    const d = JSON.parse(readFileSync(join(homedir(), '.myhi', 'secrets.json'), 'utf8'));
    const twinKey = normalizeTwinCwd(twinDir());
    return { ...(d.global || {}), ...((d.projects || {})[twinKey] || {}) };
  } catch { return {}; }
}
function resolveSecrets(names = []) {
  const store = secretStore();
  const env = {}, missing = [];
  for (const n of names) {
    if (process.env[n]) env[n] = process.env[n];
    else if (store[n]?.value && store[n].type !== 'file') env[n] = store[n].value;
    else missing.push(n);
  }
  return { env, missing };
}
/** 把输出里出现的密钥明文换成 «SECRET:NAME»（stderr 常把连接串带出来） */
function redactor(env) {
  const pairs = Object.entries(env).filter(([, v]) => v && v.length >= 8).sort((a, b) => b[1].length - a[1].length);
  return (s) => { let o = String(s || ''); for (const [n, v] of pairs) if (o.includes(v)) o = o.split(v).join(`«SECRET:${n}»`); return o; };
}

// ── 加载 ──
export function loadConnectors() {
  const out = new Map(), shadowed = [];
  for (const { dir, source } of connectorRoots()) {
    let names = [];
    try { names = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { continue; }
    for (const n of names.sort()) {
      const base = join(dir, n);
      const file = join(base, 'connector.json');
      if (!existsSync(file)) continue;
      const c = { dir: base, source, file };
      try { Object.assign(c, JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''))); }
      catch (e) { c.name = n; c.error = 'connector.json 不是有效 JSON：' + e.message; }
      c.name = c.name || n;
      if (!c.error) c.error = validate(c);
      if (out.has(c.name)) { shadowed.push({ name: c.name, source, dir: base, by: out.get(c.name).source }); continue; }
      out.set(c.name, c);
    }
  }
  return { connectors: [...out.values()], shadowed };
}

function validate(c) {
  if (!NAME_RE.test(c.name)) return `名字「${c.name}」只能用字母数字 - _`;
  // R1 只读默认：没有明确声明 readonly: true 的一律不注册
  if (c.readonly !== true) return '没有声明 "readonly": true —— 连接器必须只读，拒绝注册（写操作只准走业务系统 API + 审批闸门）';
  if (c.secrets && (!Array.isArray(c.secrets) || c.secrets.some((s) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)))) return 'secrets 要写密钥库里的名字数组，如 ["KPI_RO_DSN"]';
  if (c.type === 'command') {
    if (typeof c.runner !== 'string' || !c.runner.trim() || /^TODO/i.test(c.runner.trim())) return 'runner 还没填（本机执行只读 SQL 的命令，SQL 从 stdin 传入）';
    for (const [q, d] of Object.entries(c.queries || {})) {
      if (!NAME_RE.test(q)) return `查询名「${q}」只能用字母数字 - _`;
      const f = d?.file && safeJoin(c.dir, d.file);
      if (!f) return `查询 ${q} 的 file 要写连接器目录里的相对路径`;
      if (!existsSync(f)) return `查询 ${q} 的 SQL 文件不存在：${d.file}`;
    }
  } else if (c.type === 'http') {
    if (!/^https?:\/\//.test(String(c.baseUrl || ''))) return 'http 连接器要写 baseUrl';
    for (const [q, d] of Object.entries(c.endpoints || {})) {
      if (!NAME_RE.test(q)) return `端点名「${q}」只能用字母数字 - _`;
      if (typeof d?.path !== 'string' || !d.path.startsWith('/')) return `端点 ${q} 的 path 要以 / 开头`;
    }
  } else return `不认识的类型 ${c.type}（支持 command / http）`;
  return null;
}
function safeJoin(dir, rel) {
  if (typeof rel !== 'string' || isAbsolute(rel)) return null;
  const p = resolve(dir, rel);
  const r = relative(resolve(dir), p);
  return !r || r.startsWith('..') || isAbsolute(r) ? null : p;
}

export function getConnector(name) {
  const { connectors } = loadConnectors();
  return connectors.find((c) => c.name === name) || null;
}

// ── 只读检查 ──
/** 去掉注释和字符串字面量（含 $tag$…$tag$），剩下的才是「语句骨架」 */
export function sqlSkeleton(sql) {
  let s = String(sql || '');
  s = s.replace(/\/\*[\s\S]*?\*\//g, ' ');
  s = s.replace(/--[^\n]*/g, ' ');
  s = s.replace(/\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$/g, "''");
  s = s.replace(/'(?:[^']|'')*'/g, "''");
  s = s.replace(/"(?:[^"]|"")*"/g, 'ident');
  return s;
}
const SQL_WRITE = /\b(INSERT|UPDATE|DELETE|MERGE|UPSERT|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|COPY|CALL|DO|VACUUM|ANALYZE|REINDEX|CLUSTER|LOCK|SET|RESET|COMMENT|REFRESH|NOTIFY|LISTEN|UNLISTEN|PREPARE|EXECUTE|DEALLOCATE|DISCARD|BEGIN|START|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|ABORT|IMPORT|LOAD|SECURITY|REASSIGN|CHECKPOINT|INTO)\b/i;
const SQL_FUNC = /\b(setval|nextval|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|lo_import|lo_export|lo_unlink|pg_read_file|pg_read_binary_file|pg_ls_dir|dblink\w*|pg_advisory\w*lock\w*|set_config|txid_current|pg_switch_wal|pg_create\w*)\s*\(/i;
/** 返回 null（只读）或拒绝原因 */
export function readonlyViolation(sql) {
  const raw = String(sql || '');
  if (!raw.trim()) return 'SQL 是空的';
  if (/^\s*\\/m.test(raw)) return '不允许 psql 元命令（以 \\ 开头的行，比如 \\! 能执行 shell、\\copy 能写文件）';
  const sk = sqlSkeleton(raw);
  if (/\\/.test(sk)) return '不允许 psql 元命令（语句里出现了 \\）';
  const m = sk.match(SQL_WRITE);
  if (m) return `只读连接器不允许「${m[1].toUpperCase()}」（只能 SELECT / WITH / SHOW / EXPLAIN；SELECT … INTO 会建表，也不行）`;
  const f = sk.match(SQL_FUNC);
  if (f) return `只读连接器不允许调用 ${f[1]}()`;
  for (const stmt of sk.split(';').map((x) => x.trim()).filter(Boolean)) {
    if (!/^\(?\s*(SELECT|WITH|SHOW|EXPLAIN|VALUES|TABLE)\b/i.test(stmt)) return `只允许 SELECT / WITH / SHOW / EXPLAIN 开头的语句：「${stmt.slice(0, 40)}…」`;
    if (/^EXPLAIN\b/i.test(stmt) && /\bANALY[SZ]E\b/i.test(stmt)) return 'EXPLAIN ANALYZE 会真的执行语句，不允许';
  }
  return null;
}
/** postgres 包只读事务；mysql 开只读事务；其它方言不包（只靠静态检查 + 只读账号） */
function wrapReadonly(sql, dialect) {
  const body = String(sql).trim().replace(/;\s*$/, '');
  if (dialect === 'postgres') return `BEGIN TRANSACTION READ ONLY;\n${body};\nROLLBACK;\n`;
  if (dialect === 'mysql') return `START TRANSACTION READ ONLY;\n${body};\nROLLBACK;\n`;
  return body + ';\n';
}

// 参数：SQL 里写 {{名字}}，调用时 --param 名字=值。值只允许日期 / 数字 / 简单标识符，替换成带引号的字面量，防注入
const PARAM_VAL = /^[\w\-:. +\/一-龥]{0,100}$/;
function bindParams(sql, params = {}) {
  const missing = [];
  const out = String(sql).replace(/\{\{\s*([A-Za-z_]\w*)\s*\}\}/g, (_, k) => {
    if (!(k in params)) { missing.push(k); return _; }
    const v = String(params[k]);
    if (!PARAM_VAL.test(v)) throw new Error(`参数 ${k} 的值只能是日期 / 数字 / 简单文字（≤100 字），收到：${v.slice(0, 40)}`);
    return /^-?\d+(\.\d+)?$/.test(v) ? v : `'${v}'`;
  });
  if (missing.length) throw new Error('缺少参数：' + [...new Set(missing)].join('、') + '（用 --param 名字=值）');
  return out;
}

// ── 执行 ──
function audit(rec) {
  try {
    mkdirSync(twinDir(), { recursive: true, mode: 0o700 });
    appendFileSync(join(twinDir(), 'connector-audit.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n', { mode: 0o600 });
  } catch {}
}

/**
 * 查询。opts：{ query: 具名查询 | endpoint 名, sql: 临时 SQL（adhoc）, path: 临时 GET 路径（http + adhoc）, params, health: true }
 * 返回 { ok, out, err, ms, bytes, truncated }
 */
export async function runConnector(name, opts = {}) {
  const c = getConnector(name);
  if (!c) return { ok: false, err: `没有叫 ${name} 的连接器（myhi twin connectors 看已加载的）` };
  if (c.error) return { ok: false, err: `连接器 ${name} 没有注册成功：${c.error}` };
  const t0 = Date.now();
  let r;
  try {
    r = c.type === 'http' ? await runHttp(c, opts) : await runCommand(c, opts);
  } catch (e) { r = { ok: false, err: e.message }; }
  r.ms = Date.now() - t0;
  audit({ connector: name, what: opts.health ? 'health' : opts.query || (opts.sql ? 'adhoc-sql:' + createHash('sha256').update(String(opts.sql)).digest('hex').slice(0, 12) + ' ' + String(opts.sql).replace(/\s+/g, ' ').slice(0, 160) : opts.path ? 'adhoc-get:' + opts.path : '?'),
    ok: !!r.ok, ms: r.ms, bytes: r.bytes || 0, error: r.ok ? undefined : String(r.err || '').slice(0, 300) });
  return r;
}

function pickSql(c, opts) {
  if (opts.health) return typeof c.health === 'string' && c.health.trim() ? c.health : 'select 1';
  if (opts.query) {
    const q = (c.queries || {})[opts.query];
    if (!q) throw new Error(`连接器 ${c.name} 没有查询「${opts.query}」（有：${Object.keys(c.queries || {}).join('、') || '无'}）`);
    return bindParams(readFileSync(safeJoin(c.dir, q.file), 'utf8').replace(/^﻿/, ''), opts.params);
  }
  if (opts.sql) {
    if (c.adhoc !== true) throw new Error(`连接器 ${c.name} 没开临时 SQL（connector.json 里 "adhoc": true 才行）`);
    return bindParams(opts.sql, opts.params);
  }
  throw new Error('要指定查询名，或用 --sql 写临时只读 SQL');
}

function runCommand(c, opts) {
  let sql;
  try { sql = pickSql(c, opts); } catch (e) { return Promise.resolve({ ok: false, err: e.message }); }
  const bad = readonlyViolation(sql);
  if (bad) return Promise.resolve({ ok: false, err: '只读检查没通过：' + bad });
  const { env: secEnv, missing } = resolveSecrets(c.secrets || []);
  if (missing.length) return Promise.resolve({ ok: false, err: `密钥库里缺少：${missing.join('、')}（在 myhi 会话页「🔑 密钥」录入，作用域选全局或分身目录）` });
  const redact = redactor(secEnv);
  const input = c.readonlyWrap === false ? sql.trim() + '\n' : wrapReadonly(sql, c.dialect);
  const timeoutSec = Math.min(1800, Math.max(5, Number(c.timeoutSec) || 120));
  return new Promise((done) => {
    let out = '', err = '', size = 0, truncated = false, fin = false;
    const child = spawn(c.runner, { shell: true, cwd: c.dir, env: { ...process.env, ...secEnv, MYHI_CONNECTOR: c.name }, windowsHide: true, detached: process.platform !== 'win32' });
    const end = (r) => { if (fin) return; fin = true; clearTimeout(timer); done(r); };
    const timer = setTimeout(() => { killTree(child); end({ ok: false, err: `超过 ${timeoutSec} 秒没结束，已终止`, out: redact(out), bytes: size }); }, timeoutSec * 1000);
    child.stdout.on('data', (d) => { size += d.length; if (out.length < OUT_MAX) out += d; else truncated = true; });
    child.stderr.on('data', (d) => { if (err.length < 64 * 1024) err += d; });
    child.on('error', (e) => end({ ok: false, err: '启动 runner 失败：' + e.message }));
    child.on('close', (code) => {
      // psql 的 BEGIN / ROLLBACK 回显（没加 -q 时）去掉，免得混进结果
      let o = out;
      if (c.dialect === 'postgres' && c.readonlyWrap !== false) o = o.replace(/^BEGIN\r?\n/, '').replace(/\r?\nROLLBACK\r?\n?$/, '\n').replace(/^ROLLBACK\r?\n?$/, '');
      if (code !== 0) return end({ ok: false, err: redact(err.trim() || `runner 退出码 ${code}`).slice(-2000), out: redact(o), bytes: size });
      end({ ok: true, out: redact(o), err: redact(err.trim()).slice(-2000), bytes: size, truncated });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function runHttp(c, opts) {
  let path;
  if (opts.health) path = c.healthPath || '/';
  else if (opts.query) {
    const e = (c.endpoints || {})[opts.query];
    if (!e) return Promise.resolve({ ok: false, err: `连接器 ${c.name} 没有端点「${opts.query}」（有：${Object.keys(c.endpoints || {}).join('、') || '无'}）` });
    path = e.path;
  } else if (opts.path) {
    if (c.adhoc !== true) return Promise.resolve({ ok: false, err: `连接器 ${c.name} 没开临时查询（"adhoc": true）` });
    if (!String(opts.path).startsWith('/') || /\.\.|\/\//.test(opts.path)) return Promise.resolve({ ok: false, err: '路径要以 / 开头，不能有 .. 或 //' });
    path = opts.path;
  } else return Promise.resolve({ ok: false, err: '要指定端点名，或用 --path 写临时 GET 路径' });
  const u = new URL(String(c.baseUrl).replace(/\/+$/, '') + path);
  for (const [k, v] of Object.entries(opts.params || {})) u.searchParams.set(k, String(v));
  const { env: secEnv, missing } = resolveSecrets([...(c.token ? [c.token] : []), ...(c.secrets || [])]);
  if (missing.length) return Promise.resolve({ ok: false, err: `密钥库里缺少：${missing.join('、')}` });
  const redact = redactor(secEnv);
  const headers = { accept: 'application/json' };
  if (c.token) headers.authorization = 'Bearer ' + secEnv[c.token];
  const timeoutSec = Math.min(300, Math.max(5, Number(c.timeoutSec) || 30));
  return new Promise((done) => {
    // 只读：方法写死 GET
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, { method: 'GET', headers, timeout: timeoutSec * 1000 }, (res) => {
      let out = '', size = 0;
      res.setEncoding('utf8');
      res.on('data', (d) => { size += Buffer.byteLength(d); if (out.length < OUT_MAX) out += d; });
      res.on('end', () => done(res.statusCode < 400 ? { ok: true, out: redact(out), bytes: size } : { ok: false, err: `HTTP ${res.statusCode}`, out: redact(out).slice(0, 2000), bytes: size }));
    });
    req.on('timeout', () => req.destroy(new Error(`超过 ${timeoutSec} 秒没响应`)));
    req.on('error', (e) => done({ ok: false, err: redact(e.message) }));
    req.end();
  });
}

/** 拼给 AI 的一句话：有哪些连接器、怎么调（分身记忆提示的一部分；没有就空） */
export function connectorsPrompt() {
  let list;
  try { list = loadConnectors().connectors.filter((c) => !c.error); } catch { return ''; }
  if (!list.length) return '';
  const items = list.slice(0, 8).map((c) => {
    const qs = Object.keys((c.type === 'http' ? c.endpoints : c.queries) || {});
    return `${c.name}（${c.title ? c.title + '；' : ''}${qs.length ? '查询：' + qs.slice(0, 8).join('、') : '无具名查询'}${c.adhoc ? '；可临时只读' + (c.type === 'http' ? ' GET' : ' SQL') : ''}）`;
  });
  return `外部系统只读连接器：${items.join('；')}。用 \`myhi twin query <连接器> <查询名> [--param 名=值]\`${list.some((c) => c.adhoc) ? ' 或 `myhi twin query <连接器> --sql "SELECT …"`' : ''} 取数，不要自己拼数据库连接 / 读密钥；连接器只读，写操作只能走业务系统 API 并经主人审批。`;
}

// ---------------------------------------------------------------------------
// myhi twin check —— 防「git add -A」把分身文件带进业务仓库（RFC R3）
//   扫「git add -A 会带上的文件」（已跟踪 + 未忽略的新文件）：
//     · frontmatter 里 scope: twin 的记忆文件                    → 任何仓库都报
//     · 和 ~/.myhi/twin/memory、ledger 里某个文件内容一样        → 任何仓库都报
//     · myhi 密钥库里的密钥明文                                  → 任何仓库都报（只报名字）
//     · twin.json / scheduled*.json / runs.jsonl / connector.json / 连接器 SQL 副本 → 业务仓库报，资产仓库（有 .myhi-twin-assets）不报
//     · 资产仓库里出现 memory/、ledger/ 目录                       → 报
// ---------------------------------------------------------------------------
const hash = (buf) => createHash('sha256').update(buf).digest('hex');

function walkFiles(dir, limit = 5000) {
  const out = [];
  const stack = [dir];
  while (stack.length && out.length < limit) {
    const d = stack.pop();
    let ents = [];
    try { ents = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = join(d, e.name);
      if (e.isDirectory()) { if (e.name !== '.git' && e.name !== 'node_modules') stack.push(p); }
      else if (e.isFile()) out.push(p);
    }
  }
  return out;
}
function twinFileHashes() {
  const d = twinDir();
  const priv = new Map(), assets = new Map();
  for (const sub of ['memory', 'ledger']) for (const f of walkFiles(join(d, sub), 2000)) {
    try { const b = readFileSync(f); if (b.length > 40) priv.set(hash(b), f); } catch {}
  }
  for (const { dir } of connectorRoots()) for (const f of walkFiles(dir, 2000)) {
    try { const b = readFileSync(f); if (b.length > 40 && basename(f) !== 'README.md') assets.set(hash(b), f); } catch {}
  }
  return { priv, assets };
}

/**
 * @param {string} root 仓库根目录
 * @param {string[]} files 相对路径（git ls-files -co --exclude-standard 的结果）
 */
export function checkRepo(root, files) {
  const isAssets = existsSync(join(root, '.myhi-twin-assets'));
  const { priv, assets } = twinFileHashes();
  const secrets = Object.entries(secretStore()).filter(([, v]) => typeof v?.value === 'string' && v.value.length >= 8).map(([n, v]) => [n, v.value]);
  try {
    const d = JSON.parse(readFileSync(join(homedir(), '.myhi', 'secrets.json'), 'utf8'));
    for (const bag of Object.values(d.projects || {})) for (const [n, v] of Object.entries(bag || {})) if (typeof v?.value === 'string' && v.value.length >= 8) secrets.push([n, v.value]);
  } catch {}
  const findings = [];
  const add = (file, level, why) => findings.push({ file, level, why });
  for (const rel of files) {
    const abs = join(root, rel);
    let st; try { st = statSync(abs); } catch { continue; }
    if (!st.isFile() || st.size > 2 * 1024 * 1024) continue;
    const parts = rel.split(/[\\/]/);
    const name = parts[parts.length - 1];
    if (isAssets && (parts.includes('memory') || parts.includes('ledger'))) add(rel, '高', '资产仓库里不能放记忆 / 台账（含个人判断，只留本机）');
    if (!isAssets && /^(twin\.json|scheduled\.json|scheduled-state\.json|runs\.jsonl|connector-audit\.jsonl|\.myhi-twin-assets|twin-gate-hook\.mjs|claude-gate\.settings\.json)$/.test(name)) add(rel, '中', '分身配置 / 运行文件');
    let buf; try { buf = readFileSync(abs); } catch { continue; }
    if (buf.includes(0)) continue;   // 二进制
    const h = hash(buf);
    if (priv.has(h)) add(rel, '高', `和分身私有文件 ${priv.get(h)} 一模一样（记忆 / 台账）`);
    else if (!isAssets && assets.has(h)) add(rel, '中', `和分身连接器文件 ${assets.get(h)} 一样（连接器资产应放 twin-assets 私有仓库）`);
    const text = buf.toString('utf8');
    const fm = text.match(/^\uFEFF?---\r?\n([\s\S]{0,4000}?)\r?\n---\s*(\r?\n|$)/);
    if (fm && /^\s*scope:\s*["']?twin["']?\s*$/m.test(fm[1])) add(rel, '高', '分身记忆（frontmatter 有 scope: twin）');
    if (!isAssets && name === 'connector.json' && /"readonly"\s*:/.test(text)) add(rel, '中', '分身连接器声明');
    for (const [n, v] of secrets) if (text.includes(v)) add(rel, '高', `含密钥 ${n} 的明文`);
  }
  return { root, isAssets, scanned: files.length, findings };
}
