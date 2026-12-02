// ---------------------------------------------------------------------------
// 两台 myhi 直接互传迁移包（不经过浏览器下载再上传）
//
//   源机：生成「迁移码」= 地址候选 + 一次性票据 + HTTPS 证书指纹。先把迁移包打到本机暂存文件
//         （固定下来才能断点续传 / 分段并发拉），票据凭 X-Myhi-Ticket 头访问 /api/migrate-src/*。
//   目标机：粘贴迁移码 → 服务端自己去源机拉：多个地址并发探测取先通的；分段（8MB）并发 4 路 Range 拉，
//         单段断了从断点续，跨洋高延迟链路上比单条连接快得多；拉完校验 sha256 → 通知源机删暂存
//         → 交给原有导入流程（和上传迁移包后完全一样）。
//
//   安全：票据 32 字节随机、2 小时有效（拉取中顺延）、拉完即作废；HTTPS 按迁移码里的证书指纹固定校验
//         —— 先握手、比对指纹，通过后才把带票据的请求写进这条连接（自签证书也不会被中间人截走票据）。
// ---------------------------------------------------------------------------

import { createReadStream, createWriteStream, mkdirSync, rmSync, statSync } from 'fs';
import { open } from 'fs/promises';
import { join } from 'path';
import { randomBytes, createHash } from 'crypto';
import { request as httpRequest } from 'http';
import { request as httpsRequest } from 'https';
import { connect as tlsConnect } from 'tls';
import { isIP } from 'net';

const CODE_PREFIX = 'myhi1:';
const TICKET_TTL = 2 * 3600_000;
const MAX_OUT = 6;                 // 同时挂着的迁移码上限（暂存文件占磁盘）
const CHUNK = 8 * 1024 ** 2;
const CONC = 4;
const CHUNK_RETRIES = 8;

const sha256File = (file) => new Promise((ok, fail) => {
  const h = createHash('sha256');
  createReadStream(file).on('data', (b) => h.update(b)).on('end', () => ok(h.digest('hex'))).on('error', fail);
});
const b64u = (s) => Buffer.from(s, 'utf8').toString('base64url');

export function encodeCode(o) { return CODE_PREFIX + b64u(JSON.stringify(o)); }
export function parseCode(code) {
  const s = String(code || '').trim().replace(/\s+/g, '');
  const i = s.indexOf(CODE_PREFIX);
  if (i < 0) throw new Error('不是 myhi 迁移码（应以 myhi1: 开头）');
  let o; try { o = JSON.parse(Buffer.from(s.slice(i + CODE_PREFIX.length), 'base64url').toString('utf8')); } catch { throw new Error('迁移码不完整，请整段复制'); }
  const urls = (Array.isArray(o.u) ? o.u : []).filter((u) => typeof u === 'string' && /^https?:\/\/[^/\s]+$/.test(u)).slice(0, 12);
  if (!urls.length || typeof o.t !== 'string' || !/^[0-9a-f]{64}$/.test(o.t)) throw new Error('迁移码不完整，请整段复制');
  const fp = typeof o.f === 'string' && /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(o.f) ? o.f : null;
  return { urls, ticket: o.t, fp, name: typeof o.n === 'string' ? o.n.slice(0, 40) : '', label: typeof o.l === 'string' ? o.l.slice(0, 80) : '' };
}

// ═════════════════════════════ 源机：迁移码 ═════════════════════════════
export function createOutbox(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
  const outs = new Map();   // ticket → 记录
  const drop = (t) => { const o = outs.get(t); if (!o) return; outs.delete(t); try { rmSync(o.file, { force: true }); } catch {} };
  setInterval(() => {
    const now = Date.now();
    for (const [t, o] of outs) if (now > Math.max(o.expiresAt, (o.lastPullAt || 0) + 30 * 60_000)) drop(t);
  }, 60_000).unref();

  return {
    /** pack(out) 把迁移包写进流；返回 ticket（打包在后台进行） */
    create({ user, label, pack }) {
      const live = [...outs.values()].filter((o) => o.state !== 'done');
      if (live.length >= MAX_OUT) throw new Error(`同时挂着的迁移码太多（${MAX_OUT} 个），先等它们传完或取消`);
      mkdirSync(dir, { recursive: true });
      const ticket = randomBytes(32).toString('hex');
      const o = { ticket, user, label, file: join(dir, ticket.slice(0, 16) + '.myhipack'), state: 'packing', packed: 0, size: 0, sha256: '',
        error: '', createdAt: Date.now(), expiresAt: Date.now() + TICKET_TTL, served: 0, lastPullAt: 0, ws: null };
      outs.set(ticket, o);
      const ws = createWriteStream(o.file, { mode: 0o600 }); o.ws = ws;
      (async () => {
        try {
          await pack(ws);
          if (!outs.has(ticket)) return;
          o.size = statSync(o.file).size; o.packed = o.size;
          o.sha256 = await sha256File(o.file);
          o.state = 'ready'; o.expiresAt = Date.now() + TICKET_TTL;
        } catch (e) {
          o.state = 'error'; o.error = e.message || String(e);
          try { rmSync(o.file, { force: true }); } catch {}
        } finally { o.ws = null; }
      })();
      return ticket;
    },
    get(t) {
      const o = typeof t === 'string' ? outs.get(t) : null;
      if (o && o.ws) o.packed = o.ws.bytesWritten;
      return o || null;
    },
    byId(id) { for (const [t, o] of outs) if (t.slice(0, 16) === id) return this.get(t); return null; },
    status(o) {
      return { state: o.state, packed: o.packed, size: o.size, served: Math.min(o.served, o.size || o.served), error: o.error,
        pulling: !!o.lastPullAt && Date.now() - o.lastPullAt < 15_000, expiresAt: o.expiresAt, label: o.label };
    },
    /** 源机被拉：info / 分段 / done */
    info(o) { return { ok: true, state: o.state, packed: o.packed, size: o.size, sha256: o.sha256, error: o.error, label: o.label }; },
    serve(o, req, res) {
      if (o.state !== 'ready') return res.status(409).json({ ok: false, error: '迁移包还没打好' });
      let start = 0, end = o.size - 1;
      const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
      if (m) { start = +m[1]; if (m[2]) end = Math.min(+m[2], o.size - 1); }
      if (start > end || start >= o.size) { res.setHeader('Content-Range', `bytes */${o.size}`); return res.status(416).end(); }
      res.status(m ? 206 : 200);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', String(end - start + 1));
      if (m) res.setHeader('Content-Range', `bytes ${start}-${end}/${o.size}`);
      o.lastPullAt = Date.now();
      const rs = createReadStream(o.file, { start, end });
      rs.on('data', (b) => { o.served += b.length; o.lastPullAt = Date.now(); });
      rs.on('error', () => res.destroy());
      res.on('close', () => rs.destroy());
      rs.pipe(res);
    },
    done(o) { o.state = 'done'; o.served = o.size; try { rmSync(o.file, { force: true }); } catch {} setTimeout(() => outs.delete(o.ticket), 10 * 60_000).unref(); },
    cancel(t) { const o = outs.get(t); if (o?.ws) o.ws.destroy(new Error('已取消')); drop(t); },
  };
}

// ═════════════════════════════ 目标机：拉取 ═════════════════════════════
// HTTPS：先 TLS 握手、核对证书指纹，通过后才把这条连接交给 HTTP 请求（票据不会发给冒充者）
function call(base, path, { fp, ticket, method = 'GET', headers = {}, timeout = 15000 } = {}) {
  const u = new URL(path, base);
  const https = u.protocol === 'https:';
  return new Promise((ok, fail) => {
    const opts = {
      method, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || (https ? 443 : 80), path: u.pathname + u.search,
      headers: { 'X-Myhi-Ticket': ticket, ...headers },   // 不传 agent：https 时 Node 才会用下面的 createConnection（agent:false 会另建默认 Agent 照常校验证书）
    };
    if (https) {
      opts.createConnection = (o, cb) => {
        const host = opts.hostname;
        const s = tlsConnect({ host, port: +opts.port, servername: isIP(host) ? undefined : host, rejectUnauthorized: false });
        const t = setTimeout(() => s.destroy(new Error('连接超时')), timeout);
        s.once('secureConnect', () => {
          clearTimeout(t);
          const got = s.getPeerCertificate()?.fingerprint256;
          if (fp && got !== fp) { s.destroy(); return cb(new Error('对方证书和迁移码不符（地址不对，或连接被冒充）')); }
          cb(null, s);
        });
        s.once('error', (e) => { clearTimeout(t); cb(e); });
      };
    }
    const req = (https ? httpsRequest : httpRequest)(opts, ok);
    req.setTimeout(timeout, () => req.destroy(new Error('请求超时')));
    req.on('error', fail);
    req.end();
  });
}
async function callJson(base, path, opt) {
  const res = await call(base, path, opt);
  const chunks = []; for await (const c of res) chunks.push(c);
  let j; try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error(`对方返回异常（HTTP ${res.statusCode}）`); }
  if (res.statusCode === 404 || res.statusCode === 401) throw Object.assign(new Error(j.error || '迁移码无效或已过期'), { fatal: true });
  return j;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createPuller(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
  const jobs = new Map();
  setInterval(() => {   // 结束的任务 1 小时后清掉（ready 的文件已交给导入流程，由它负责删）
    for (const [id, j] of jobs) if (j.endedAt && Date.now() - j.endedAt > 3600_000) { jobs.delete(id); if (j.state !== 'ready') try { rmSync(j.file, { force: true }); } catch {} }
  }, 600_000).unref();

  async function run(j, onReady) {
    const { urls, ticket, fp } = j.code;
    // ① 多个地址并发探测，先通的那个用到底
    j.state = 'connecting';
    const errs = [];
    const first = await Promise.any(urls.map((u) => callJson(u, '/api/migrate-src/info', { fp, ticket, timeout: 6000 })
      .then((info) => ({ u, info }), (e) => { errs.push(`${u}：${e.message}`); throw e; })))
      .catch(() => null);
    if (!first) throw new Error('连不上源 myhi。\n' + errs.join('\n'));
    j.base = first.u;
    let info = first.info;
    if (!info.ok) throw new Error(info.error || '迁移码无效或已过期');
    // ② 等源机打包
    j.state = 'waiting';
    while (info.state === 'packing') {
      if (j.canceled) return;
      j.packed = info.packed || 0;
      await sleep(1500);
      info = await callJson(j.base, '/api/migrate-src/info', { fp, ticket }).catch((e) => { if (e.fatal) throw e; return info; });
    }
    if (info.state === 'error') throw new Error('源 myhi 打包失败：' + info.error);
    if (info.state === 'done') throw new Error('这个迁移码已经用过了，请在源 myhi 上重新生成');
    if (info.state !== 'ready' || !info.size) throw new Error(info.error || '源 myhi 状态异常');
    j.size = info.size;
    // ③ 分段并发拉
    j.state = 'downloading'; j.dlStart = Date.now();
    const fh = await open(j.file, 'w', 0o600);
    try {
      const chunks = [];
      for (let s = 0; s < j.size; s += CHUNK) chunks.push({ s, e: Math.min(s + CHUNK, j.size) - 1, got: 0 });
      let next = 0;
      const worker = async () => {
        while (next < chunks.length) {
          const c = chunks[next++];
          for (let tries = 0; ; tries++) {
            if (j.canceled || j.halt) return;
            const before = c.got;
            try {
              const from = c.s + c.got;
              const res = await call(j.base, '/api/migrate-src/pack', { fp, ticket, headers: { Range: `bytes=${from}-${c.e}` }, timeout: 60000 });
              if (res.statusCode !== 206) { res.resume(); throw Object.assign(new Error(`源 myhi 返回 HTTP ${res.statusCode}`), { fatal: res.statusCode === 404 }); }
              j.reqs.add(res);
              try {
                for await (const b of res) {
                  if (j.canceled || j.halt) { res.destroy(); return; }
                  const n = Math.min(b.length, c.e - (c.s + c.got) + 1);
                  await fh.write(b, 0, n, c.s + c.got);
                  c.got += n; j.got += n;
                }
              } finally { j.reqs.delete(res); }
              if (c.s + c.got > c.e) break;
              throw new Error('连接中断');
            } catch (e) {
              if (j.canceled || j.halt) return;
              if (e.fatal || tries >= CHUNK_RETRIES) { j.halt = true; for (const r of j.reqs) r.destroy(); throw e; }
              j.retries++;
              if (c.got > before) tries = -1;   // 这次传动了：只是链路抖一下，重试计数清零
              await sleep(Math.min(15000, 1000 * 2 ** Math.max(0, tries)));
            }
          }
        }
      };
      await Promise.all(Array.from({ length: CONC }, worker));
    } finally { await fh.close(); j.dlEnd = Date.now(); }
    if (j.canceled) return;
    // ④ 校验 → 通知源机删暂存 → 交给导入流程
    j.state = 'verifying';
    if (info.sha256 && (await sha256File(j.file)) !== info.sha256) throw new Error('校验失败：收到的文件和源机不一致，请重试');
    callJson(j.base, '/api/migrate-src/done', { fp, ticket, method: 'POST' }).catch(() => {});
    j.result = await onReady(j.file);
    j.state = 'ready';
  }

  return {
    start({ code, user, onReady }) {
      const parsed = parseCode(code);
      mkdirSync(dir, { recursive: true });
      const id = randomBytes(12).toString('hex');
      const j = { id, user, code: parsed, from: parsed.name, label: parsed.label, file: join(dir, id + '.myhipack'),
        state: 'connecting', base: '', size: 0, packed: 0, got: 0, retries: 0, error: '', dlStart: 0, dlEnd: 0, endedAt: 0, canceled: false, halt: false, reqs: new Set(), result: null };
      jobs.set(id, j);
      run(j, onReady).catch((e) => { j.state = 'error'; j.error = e.message || String(e); try { rmSync(j.file, { force: true }); } catch {} })
        .finally(() => { j.endedAt = Date.now(); });
      return id;
    },
    get: (id) => jobs.get(id) || null,
    status(j) {
      const secs = j.dlStart ? ((j.dlEnd || Date.now()) - j.dlStart) / 1000 : 0;
      return { id: j.id, state: j.state, from: j.from, label: j.label, base: j.base, size: j.size, packed: j.packed, got: j.got,
        speed: secs > 0.5 ? Math.round(j.got / secs) : 0, retries: j.retries, error: j.error, ...(j.state === 'ready' ? j.result : {}) };
    },
    cancel(j) {
      j.canceled = true; j.state = 'canceled'; j.endedAt = Date.now();
      for (const r of j.reqs) r.destroy();
      // 不通知源机作废：迁移码还能再拉一次（源机那边过期 / 手动取消时才删暂存）
      setTimeout(() => { try { rmSync(j.file, { force: true }); } catch {} }, 2000).unref();
    },
  };
}
