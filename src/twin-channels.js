// ---------------------------------------------------------------------------
// 分身层 · M3 推送通道（Channel）
//
//   统一接口：send({ markdown, to }) → { ok, errcode, raw, error }
//   通道在 ~/.myhi/twin/twin.json 的 channels 里声明（只放非敏感项；凭证一律用 myhi 密钥库的名字引用）：
//
//     "channels": {
//       "me":     { "type": "command", "command": "bash ~/bin/push_me.sh", "self": true, "maxBytes": 3800 },
//       "wecom":  { "type": "wecom-app", "corpId": "ww…", "agentId": 1000002, "secret": "WECOM_APP_SECRET",
//                   "toUser": "zhangsan", "self": true }
//     }
//     web（myhi-web）内置、不用声明：消息落进分身会话，首页任务卡片亮「新完成」，手机上 myhi 直接看到。
//
//   类型：
//     command    跑一条本机命令，markdown 走 stdin。退出码 0 = 成功；stdout 里最后一行 JSON 有 errcode 且非 0 = 失败。
//                环境变量带上 myhi 密钥库（全局 + 分身目录项目级，同 Layer A），所以脚本里用 $NAME 取凭证、不落盘。
//                公司 / 业务相关的推送（比如从业务库现取企微凭证再发）写成本机脚本挂在这里 —— 不进 myhi 仓库。
//     wecom-app  企业微信自建应用单发（公开 API：gettoken + message/send，markdown 消息）。
//                corpsecret 存 myhi 密钥库，这里只写名字；企微 markdown 单条 ≤ 4096 字节，超了发送前就报错。
//
//   self：收件人是机主本人。审批闸门（M4）上线前，自动推送只发 self 通道；发给别人的必须等闸门。
// ---------------------------------------------------------------------------

import { spawn } from 'child_process';
import { request as httpsRequest } from 'https';
import { homedir } from 'os';
import { loadTwinConfig, twinDir } from './twin.js';
import { resolveSecretsForCwd, applySecretsToEnv, buildRedactor } from './secrets.js';

const WECOM_MAX = 4096;
const CMD_TIMEOUT_SEC = 30;


/** 结束整棵进程树：shell:true 时 child 只是外层 sh / cmd，直接 kill 会留下孤儿（实测：超时报了「已终止」，真正干活的进程还在跑） */
function killTree(child) {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');   // detached: true 时 child 是进程组组长
  } catch { try { child.kill('SIGKILL'); } catch {} }
}

export const byteLen = (s) => Buffer.byteLength(String(s || ''), 'utf8');

/** 截到 max 字节以内（按字符截，不切坏多字节字），超了在末尾挂 footer */
export function fitBytes(md, max, footer = '\n\n…（内容过长已截断，全文见 myhi）') {
  md = String(md || '');
  if (!max || byteLen(md) <= max) return md;
  const budget = max - byteLen(footer);
  let lo = 0, hi = md.length;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (byteLen(md.slice(0, mid)) <= budget) lo = mid; else hi = mid - 1; }
  return md.slice(0, lo).replace(/\s+$/, '') + footer;
}

/** 所有通道（含内置 web）：{ name: { type, self, maxBytes, … } }；配置写错的带 error */
export function loadChannels(conf = loadTwinConfig()) {
  const out = { web: { type: 'myhi-web', self: true, builtin: true } };
  const raw = conf?.channels && typeof conf.channels === 'object' ? conf.channels : {};
  for (const [name, c] of Object.entries(raw)) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) continue;
    if (!c || typeof c !== 'object') continue;
    const ch = { ...c, self: c.self === true };
    if (ch.type === 'command') {
      if (!ch.command || typeof ch.command !== 'string') ch.error = '没写 command';
      ch.maxBytes = Number(ch.maxBytes) > 0 ? Number(ch.maxBytes) : 0;
    } else if (ch.type === 'wecom-app') {
      if (!ch.corpId || !ch.agentId || !ch.secret) ch.error = '要写 corpId / agentId / secret（密钥库里的名字）';
      ch.maxBytes = Math.min(WECOM_MAX, Number(ch.maxBytes) > 0 ? Number(ch.maxBytes) : WECOM_MAX);
    } else if (ch.type === 'myhi-web') {
      ch.self = true;
    } else ch.error = `不认识的通道类型 ${ch.type}（支持 command / wecom-app / myhi-web）`;
    out[name] = ch;
  }
  return out;
}

/** 给 API / UI 看的通道清单：不带命令全文 / corpId 之外的东西 */
export function publicChannels() {
  return Object.entries(loadChannels()).map(([name, c]) => ({
    name, type: c.type, self: !!c.self, maxBytes: c.maxBytes || null, builtin: !!c.builtin, error: c.error || null,
  }));
}

/**
 * 发一条。strict：超过通道字节上限直接报错（不替你截断——要截断调用方先 fitBytes）。
 * @param {string} name 通道名
 * @param {{ markdown: string, to?: string, sessionId?: string, title?: string }} msg
 * @param {{ webNotice?: (msg) => object }} deps  myhi-web 由 server 注入（往会话里落一条通知）
 */
export async function sendVia(name, msg, deps = {}) {
  const ch = loadChannels()[name];
  if (!ch) return { ok: false, error: `没有叫 ${name} 的通道（twin.json channels 里声明）` };
  if (ch.error) return { ok: false, error: `通道 ${name} 配置有误：${ch.error}` };
  const markdown = String(msg?.markdown || '').trim();
  if (!markdown) return { ok: false, error: '内容为空' };
  if (ch.maxBytes && byteLen(markdown) > ch.maxBytes) {
    return { ok: false, error: `内容 ${byteLen(markdown)} 字节，超过通道 ${name} 的上限 ${ch.maxBytes} 字节` };
  }
  try {
    if (ch.type === 'myhi-web') {
      if (!deps.webNotice) return { ok: false, error: 'myhi-web 通道只能在 myhi server 里用' };
      return deps.webNotice({ ...msg, markdown }) || { ok: true };
    }
    if (ch.type === 'command') return await sendCommand(ch, markdown, msg?.to);
    if (ch.type === 'wecom-app') return await sendWecom(ch, markdown, msg?.to);
  } catch (e) {
    return { ok: false, error: e.message };
  }
  return { ok: false, error: '未知通道类型' };
}

// ── command ──
function sendCommand(ch, markdown, to) {
  return new Promise((resolve) => {
    const cmd = ch.command.replace(/^~(?=[\\/])/, homedir());
    const env = applySecretsToEnv({ ...process.env, MYHI_PUSH_TO: to || ch.to || '', MYHI_PUSH_BYTES: String(byteLen(markdown)) }, twinDir());
    let out = '', err = '', done = false;
    const child = spawn(cmd, { shell: true, cwd: twinDir(), env, windowsHide: true, detached: process.platform !== 'win32' });
    const redact = buildRedactor() || ((s) => s);
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    const timeoutSec = Math.min(300, Number(ch.timeoutSec) || CMD_TIMEOUT_SEC);
    const timer = setTimeout(() => { killTree(child); finish({ ok: false, error: `推送命令 ${timeoutSec} 秒没结束，已终止` }); }, timeoutSec * 1000);
    child.stdout.on('data', (d) => { if (out.length < 20000) out += d; });
    child.stderr.on('data', (d) => { if (err.length < 20000) err += d; });
    child.on('error', (e) => finish({ ok: false, error: '推送命令启动失败：' + e.message }));
    child.on('close', (code) => {
      // stdout 最后一个 JSON 行里有 errcode 就以它为准（企微等接口风格），否则看退出码
      let errcode = null, json = null;
      for (const line of out.trim().split(/\r?\n/).reverse()) {
        const m = line.match(/\{.*\}/);
        if (!m) continue;
        try { json = JSON.parse(m[0]); if (json && 'errcode' in json) { errcode = Number(json.errcode); break; } } catch {}
      }
      const raw = redact((out.trim() || err.trim()).slice(-500));
      if (code !== 0) return finish({ ok: false, errcode, raw, error: `推送命令退出码 ${code}${err.trim() ? '：' + redact(err.trim().slice(-300)) : ''}` });
      if (errcode != null && errcode !== 0) return finish({ ok: false, errcode, raw, error: `errcode=${errcode}${json?.errmsg ? ' ' + json.errmsg : ''}` });
      finish({ ok: true, errcode: errcode ?? 0, raw });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(markdown);
  });
}

// ── wecom-app ──
const _tokens = new Map();   // corpId|secretName → { token, exp }
function httpsJson(method, url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = httpsRequest({ method, hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, timeout: 15000,
      headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {} }, (res) => {
      let s = ''; res.setEncoding('utf8');
      res.on('data', (c) => { s += c; });
      res.on('end', () => { try { resolve(JSON.parse(s)); } catch { reject(new Error(`接口返回不是 JSON（HTTP ${res.statusCode}）`)); } });
    });
    req.on('timeout', () => req.destroy(new Error('请求企业微信超时')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
async function wecomToken(ch, force = false) {
  const key = ch.corpId + '|' + ch.secret;
  const hit = _tokens.get(key);
  if (!force && hit && hit.exp > Date.now()) return hit.token;
  const sec = resolveSecretsForCwd(twinDir())[ch.secret];
  if (!sec?.value) throw new Error(`myhi 密钥库里没有 ${ch.secret}（在会话「🔑 密钥」里录入，全局或分身目录都行）`);
  const base = (ch.apiBase || 'https://qyapi.weixin.qq.com').replace(/\/+$/, '');
  const r = await httpsJson('GET', `${base}/cgi-bin/gettoken?corpid=${encodeURIComponent(ch.corpId)}&corpsecret=${encodeURIComponent(sec.value)}`);
  if (r.errcode) throw Object.assign(new Error(`获取企微 access_token 失败：errcode=${r.errcode} ${r.errmsg || ''}`), { errcode: r.errcode });
  _tokens.set(key, { token: r.access_token, exp: Date.now() + Math.max(60, (r.expires_in || 7200) - 300) * 1000 });
  return r.access_token;
}
async function sendWecom(ch, markdown, to) {
  const base = (ch.apiBase || 'https://qyapi.weixin.qq.com').replace(/\/+$/, '');
  if (!to && !ch.toUser) return { ok: false, error: 'wecom-app 通道要写 toUser（收件人的企微 userid），不默认发全员' };
  const body = { touser: to || ch.toUser, msgtype: 'markdown', agentid: Number(ch.agentId), markdown: { content: markdown } };
  for (let attempt = 0; attempt < 2; attempt++) {
    let token;
    try { token = await wecomToken(ch, attempt > 0); } catch (e) { return { ok: false, errcode: e.errcode ?? null, error: e.message }; }
    const r = await httpsJson('POST', `${base}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`, body);
    if ((r.errcode === 40014 || r.errcode === 42001) && attempt === 0) continue;   // token 失效：换一个重发一次
    const raw = JSON.stringify({ errcode: r.errcode, errmsg: r.errmsg, invaliduser: r.invaliduser || undefined });
    if (r.errcode) return { ok: false, errcode: r.errcode, raw, error: `errcode=${r.errcode} ${r.errmsg || ''}` };
    if (r.invaliduser) return { ok: false, errcode: 0, raw, error: `收件人无效：${r.invaliduser}` };
    return { ok: true, errcode: 0, raw };
  }
  return { ok: false, error: '企微 token 反复失效' };
}
