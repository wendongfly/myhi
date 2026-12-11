// 「💡 问一问 / 解释」的历史与收藏。
// 存在服务端 ~/.myhi/asides/<用户>.json（0600）：手机上问的电脑上也能看到；按人分开，旁观者之间互不可见；
// 不跟着会话走（会话删了收藏还在，记下任务名，会话还在就能跳回去）。
// 开了隐私护栏的会话，回答在落这里之前已经还原成真名，所以文件权限和 pseudo-maps 一样只给属主。
// 保留：普通历史 30 天 + 每人最多 200 段；⭐ 收藏永久，不过期、不占名额，只有手动取消才删。
import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { createHash, randomBytes } from 'crypto';

export const KEEP_DAYS = 30;
export const KEEP_MAX = 200;
const MAX_ITEMS = 40;        // 一段问答最多存多少轮
const MAX_FAV = 2000;        // 收藏的安全上限（防失控，不是正常会碰到的）
const CLIP = { selection: 4000, context: 4000, userAsk: 1500, q: 2000, a: 20000, title: 200 };

const dir = () => join(homedir(), '.myhi', 'asides');
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) : s; };
// 主口令 / 令牌登录在不同入口叫「用户」「管理员」，是同一个人
export const asideUser = (name) => (!name || name === '管理员' ? '用户' : String(name));
const fileOf = (user) => join(dir(), createHash('sha256').update(asideUser(user)).digest('hex').slice(0, 20) + '.json');
export const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(id);
export const newId = () => 't' + Date.now().toString(36) + randomBytes(4).toString('hex');

const _cache = new Map();   // user → threads[]
function load(user) {
  user = asideUser(user);
  if (_cache.has(user)) return _cache.get(user);
  let threads = [];
  try { const d = JSON.parse(readFileSync(fileOf(user), 'utf8')); if (Array.isArray(d.threads)) threads = d.threads.filter((t) => t && validId(t.id)); } catch {}
  _cache.set(user, threads);
  if (prune(threads)) save(user);
  return threads;
}
function save(user) {
  user = asideUser(user);
  const threads = _cache.get(user) || [];
  mkdirSync(dir(), { recursive: true, mode: 0o700 });
  const f = fileOf(user), tmp = f + '.tmp';
  writeFileSync(tmp, JSON.stringify({ user, threads }), { mode: 0o600 });
  renameSync(tmp, f);
}
// 清掉过期 / 超额的普通历史；收藏不动。返回是否删了东西
function prune(threads, now = Date.now()) {
  const before = threads.length;
  const cut = now - KEEP_DAYS * 86400_000;
  let plain = 0;
  threads.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  for (let i = threads.length - 1; i >= 0; i--) if (!threads[i].fav && (threads[i].updatedAt || 0) < cut) threads.splice(i, 1);
  for (let i = 0; i < threads.length; i++) {
    if (threads[i].fav) continue;
    if (++plain > KEEP_MAX) { threads.splice(i, 1); i--; }
  }
  return threads.length !== before;
}

/** 记一轮问答（回答成功才记）。thread 不存在就新建 */
export function recordTurn(user, { threadId, sessionId, title, selection, context, userAsk, q, a }) {
  if (!validId(threadId) || !String(a || '').trim()) return null;
  const threads = load(user);
  const now = Date.now();
  let t = threads.find((x) => x.id === threadId);
  if (!t) {
    t = { id: threadId, sessionId: String(sessionId || ''), title: clip(title, CLIP.title), selection: clip(selection, CLIP.selection),
      context: clip(context, CLIP.context), userAsk: clip(userAsk, CLIP.userAsk), items: [], fav: false, createdAt: now, updatedAt: now };
    threads.unshift(t);
  }
  t.items.push({ q: clip(q, CLIP.q), a: clip(a, CLIP.a), at: now });
  if (t.items.length > MAX_ITEMS) t.items.splice(0, t.items.length - MAX_ITEMS);
  t.updatedAt = now;
  prune(threads, now);
  save(user);
  return t;
}

const summary = (t) => ({
  id: t.id, sessionId: t.sessionId, title: t.title, fav: !!t.fav, createdAt: t.createdAt, updatedAt: t.updatedAt,
  selection: clip(t.selection, 160), q: clip(t.items.find((i) => i.q)?.q || '', 120), a: clip(t.items[0]?.a || '', 160), count: t.items.length,
});

/** 列表：fav 只看收藏；sessionId 只看某任务；q 在选中内容 / 问 / 答 / 任务名里搜 */
export function listThreads(user, { fav = false, sessionId = '', q = '', limit = 300 } = {}) {
  const kw = String(q || '').trim().toLowerCase();
  return load(user)
    .filter((t) => (!fav || t.fav) && (!sessionId || t.sessionId === sessionId))
    .filter((t) => !kw || [t.title, t.selection, ...t.items.flatMap((i) => [i.q, i.a])].some((s) => String(s || '').toLowerCase().includes(kw)))
    .slice(0, limit).map(summary);
}
export function getThread(user, id) { return load(user).find((t) => t.id === id) || null; }
export function setFav(user, id, fav) {
  const threads = load(user);
  const t = threads.find((x) => x.id === id);
  if (!t) return { ok: false, error: '找不到这段问答（可能已过期被清理）' };
  if (fav && !t.fav && threads.filter((x) => x.fav).length >= MAX_FAV) return { ok: false, error: `收藏已满 ${MAX_FAV} 条，先清理一些` };
  t.fav = !!fav;
  t.updatedAt = Date.now();   // 取消收藏后从现在起再留 30 天，不会一点就没
  prune(threads);
  save(user);
  return { ok: true };
}
export function deleteThread(user, id) {
  const threads = load(user);
  const i = threads.findIndex((x) => x.id === id);
  if (i < 0) return false;
  threads.splice(i, 1);
  save(user);
  return true;
}

// ── 迁移包：只带收藏（普通历史本来就会过期）──
/** 某个任务下这个人的收藏（完整内容，导出用） */
export function favsOfSession(user, sessionId) {
  if (!sessionId) return [];
  return load(user).filter((t) => t.fav && t.sessionId === sessionId);
}
/** 导入：收藏挂到新任务上，归导入的人；同 id 已有就跳过（同一个包导两次不重复） */
export function importFavs(user, sessionId, title, list) {
  if (!Array.isArray(list) || !list.length) return 0;
  const threads = load(user);
  let n = 0;
  for (const x of list) {
    if (!x || !validId(x.id) || !Array.isArray(x.items) || threads.some((t) => t.id === x.id)) continue;
    threads.push({
      id: x.id, sessionId: String(sessionId || ''), title: clip(title || x.title, CLIP.title), selection: clip(x.selection, CLIP.selection),
      context: clip(x.context, CLIP.context), userAsk: clip(x.userAsk, CLIP.userAsk), fav: true,
      items: x.items.slice(-MAX_ITEMS).map((i) => ({ q: clip(i?.q, CLIP.q), a: clip(i?.a, CLIP.a), at: Number(i?.at) || Date.now() })),
      createdAt: Number(x.createdAt) || Date.now(), updatedAt: Number(x.updatedAt) || Date.now(),
    });
    n++;
  }
  if (n) save(user);
  return n;
}

export function _resetCacheForTest() { _cache.clear(); }
export const _existsForTest = (user) => existsSync(fileOf(user));
