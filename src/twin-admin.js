// ---------------------------------------------------------------------------
// 分身层 · 网页管理（设置 →「🧬 分身」）：开启 / 记忆 / 定时任务 / 推送通道 / 审批闸门 / 资产仓库
//
//   命令行（myhi twin …）能做的事这里都能在手机上做。server.js 只挂薄路由（twinGuard：只有机主能改）。
//   原则：
//     · 写 twin.json 保留用户手写的其它字段（updateTwinConfig）
//     · 凭证永远只写密钥库里的名字：页面上只能从已有密钥名里选，不收明文
//     · 资产仓库 git 操作要 token 时，token 只拼进这一条命令的 URL，不写进 remote / git 配置，输出里抹掉
// ---------------------------------------------------------------------------

import { execFile } from 'child_process';
import { join, basename } from 'path';
import { homedir } from 'os';
import { existsSync, readFileSync, writeFileSync, readdirSync, rmSync, renameSync, mkdirSync, statSync } from 'fs';
import {
  twinPaths, twinDir, loadTwinConfig, updateTwinConfig, normalizeTask, loadRawTasks, saveRawTasks, normalizeTwinCwd, initTwin,
} from './twin.js';
import { listTemplates } from './twin-templates.js';

// ── 记忆 ──
const MEM_TYPES = ['user', 'feedback', 'project', 'reference'];
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}\.md$/;

function parseFrontmatter(text) {
  const m = text.match(/^﻿?---\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^\s*([A-Za-z_]+):\s*(.*)$/);
    if (kv && kv[2] !== '') meta[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
  }
  return { meta, body: m[2] };
}
const oneLine = (s, n) => String(s || '').replace(/[\r\n]+/g, ' ').trim().slice(0, n);

export function listMemory() {
  const p = twinPaths();
  let index = '';
  try { index = readFileSync(p.index, 'utf8'); } catch {}
  const entries = [];
  let files = [];
  try { files = readdirSync(p.memory).filter((f) => f.endsWith('.md') && f !== 'MEMORY.md'); } catch {}
  for (const f of files.sort()) {
    let text = '';
    try { text = readFileSync(join(p.memory, f), 'utf8'); } catch { continue; }
    const { meta, body } = parseFrontmatter(text);
    entries.push({ file: f, name: meta.name || f.replace(/\.md$/, ''), description: meta.description || '', type: meta.type || '',
      body: body.trim(), inIndex: index.includes(`(${f})`), mtime: statSync(join(p.memory, f)).mtimeMs });
  }
  return { index, indexChars: index.trim().length, entries };
}

function slugFile(name) {
  const ascii = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);
  return (ascii && ascii.length >= 3 ? ascii : 'mem-' + Date.now().toString(36)) + '.md';
}

/** 新建 / 修改一条记忆：写文件（frontmatter 带 scope: twin）+ 维护 MEMORY.md 索引行 */
export function saveMemory({ file, title, description, type, body }) {
  const p = twinPaths();
  if (!existsSync(p.dir)) throw new Error('还没有开启分身');
  title = oneLine(title, 80);
  description = oneLine(description, 150);
  if (!title) throw new Error('标题不能为空');
  if (!description) throw new Error('一句话说明不能为空（会进索引，AI 靠它判断要不要读正文）');
  if (!MEM_TYPES.includes(type)) type = 'user';
  body = String(body || '').replace(/\r\n/g, '\n').trim();
  if (body.length > 20000) throw new Error('正文太长（>2 万字），拆成几条');
  if (file) { if (!FILE_RE.test(file) || !existsSync(join(p.memory, file))) throw new Error('这条记忆不存在了'); }
  else { file = slugFile(title); let i = 2; while (existsSync(join(p.memory, file))) file = file.replace(/(-\d+)?\.md$/, `-${i++}.md`); }
  mkdirSync(p.memory, { recursive: true, mode: 0o700 });
  const slug = file.replace(/\.md$/, '');
  const text = `---\nname: ${slug}\ndescription: ${description}\nscope: twin\nmetadata:\n  type: ${type}\n---\n\n${body}\n`;
  writeFileSync(join(p.memory, file), text, { mode: 0o600 });
  // 索引：同一文件的行替换，没有就追加
  let idx = '';
  try { idx = readFileSync(p.index, 'utf8'); } catch {}
  const line = `- [${title.replace(/[\[\]]/g, '')}](${file}) — ${description}`;
  const lines = idx.split(/\r?\n/).filter((l, i, a) => !(i === a.length - 1 && l === ''));
  const at = lines.findIndex((l) => l.includes(`](${file})`));
  if (at >= 0) lines[at] = line; else lines.push(line);
  writeFileSync(p.index, lines.join('\n') + '\n', { mode: 0o600 });
  return { file };
}

export function deleteMemory(file) {
  const p = twinPaths();
  if (!FILE_RE.test(file || '')) throw new Error('文件名不对');
  rmSync(join(p.memory, file), { force: true });
  let idx = '';
  try { idx = readFileSync(p.index, 'utf8'); } catch {}
  writeFileSync(p.index, idx.split(/\r?\n/).filter((l) => !l.includes(`](${file})`)).join('\n').replace(/\n*$/, '\n'), { mode: 0o600 });
}

// ── 定时任务 ──
const TASK_FIELDS = ['id', 'name', 'prompt', 'cron', 'at', 'cwd', 'enabled', 'catchUp', 'maxLateHours', 'timeoutMin', 'fresh', 'model', 'push', 'pushOn'];
export function upsertTask(input) {
  const raw = {};
  for (const k of TASK_FIELDS) if (input[k] !== undefined && input[k] !== null && input[k] !== '') raw[k] = input[k];
  if (raw.cron) delete raw.at;
  if (raw.cwd && raw.cwd === twinDir()) delete raw.cwd;   // 默认值不写进去，清单保持干净
  const r = normalizeTask(raw);
  if (r.error) throw new Error(r.error);
  const list = loadRawTasks();
  const i = list.findIndex((t) => t?.id === raw.id);
  if (i >= 0) {
    // 保留 createdAt；表单没传的可选字段视为清空（cron ↔ at 互斥）
    list[i] = { ...raw, createdAt: list[i].createdAt };
  } else list.push({ ...raw, createdAt: new Date().toISOString() });
  saveRawTasks(list);
  return r.task;
}
export function deleteTask(id) {
  const list = loadRawTasks();
  const left = list.filter((t) => t?.id !== id);
  if (left.length === list.length) throw new Error('没有这个任务');
  saveRawTasks(left);
}

// ── 推送通道 ──
const CH_NAME = /^[A-Za-z0-9_-]{1,32}$/;
export function upsertChannel(name, c) {
  if (!CH_NAME.test(name || '') || name === 'web') throw new Error('通道名只能用字母数字 - _（web 是内置的）');
  const ch = { type: c.type, self: c.self === true };
  if (c.type === 'command') {
    if (!String(c.command || '').trim()) throw new Error('要填命令');
    ch.command = String(c.command).trim();
    if (Number(c.maxBytes) > 0) ch.maxBytes = Math.floor(Number(c.maxBytes));
    if (Number(c.timeoutSec) > 0) ch.timeoutSec = Math.min(300, Math.floor(Number(c.timeoutSec)));
  } else if (c.type === 'wecom-app') {
    for (const k of ['corpId', 'agentId', 'secret', 'toUser']) if (!String(c[k] || '').trim()) throw new Error(`企业微信应用要填 ${k}`);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(c.secret)) throw new Error('secret 要选密钥库里的名字（不是填明文）');
    Object.assign(ch, { corpId: String(c.corpId).trim(), agentId: Number(c.agentId), secret: c.secret, toUser: String(c.toUser).trim() });
    if (c.apiBase) ch.apiBase = String(c.apiBase).trim();
    if (Number(c.maxBytes) > 0) ch.maxBytes = Math.min(4096, Math.floor(Number(c.maxBytes)));
  } else throw new Error('类型只能是 command（本机脚本）或 wecom-app（企业微信应用）');
  updateTwinConfig((conf) => { conf.channels = conf.channels || {}; conf.channels[name] = ch; });
}
export function deleteChannel(name) {
  updateTwinConfig((conf) => { if (conf.channels) delete conf.channels[name]; });
}

// ── 审批闸门 ──
export function saveGates(g) {
  const rules = (Array.isArray(g.rules) ? g.rules : []).filter((r) => r && String(r.pattern || '').trim()).map((r) => ({ name: oneLine(r.name, 40) || '自定义规则', pattern: String(r.pattern).trim() }));
  const allow = (Array.isArray(g.allow) ? g.allow : []).map((x) => String(x).trim()).filter(Boolean);
  for (const p of [...rules.map((r) => r.pattern), ...allow]) { try { new RegExp(p, 'i'); } catch (e) { throw new Error(`正则写错了：${p}（${e.message}）`); } }
  updateTwinConfig((conf) => {
    conf.gates = {
      ...(conf.gates || {}),
      enabled: g.enabled !== false,
      scope: g.scope === 'all' ? 'all' : 'twin',
      timeoutMin: Math.min(120, Math.max(1, Number(g.timeoutMin) || 10)),
      notify: (Array.isArray(g.notify) ? g.notify : []).map(String).filter((x) => CH_NAME.test(x)),
      rules, allow,
    };
  });
}

// ── 密钥名（给下拉框选；不含值）──
export function secretNames() {
  try {
    const d = JSON.parse(readFileSync(join(homedir(), '.myhi', 'secrets.json'), 'utf8'));
    const tw = (d.projects || {})[normalizeTwinCwd(twinDir())] || {};
    return [...new Set([...Object.keys(d.global || {}), ...Object.keys(tw)])].sort();
  } catch { return []; }
}
function secretValue(name) {
  try {
    const d = JSON.parse(readFileSync(join(homedir(), '.myhi', 'secrets.json'), 'utf8'));
    const tw = (d.projects || {})[normalizeTwinCwd(twinDir())] || {};
    return (tw[name] || (d.global || {})[name])?.value || '';
  } catch { return ''; }
}

// ── 资产仓库（~/.myhi/twin/assets）──
const assetsDir = () => join(twinDir(), 'assets');
function git(args, { cwd, timeout = 120000, scrub = [] } = {}) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      let out = String(stdout || '') + String(stderr || '');
      for (const s of scrub) if (s) out = out.split(s).join('***');
      resolve({ ok: !err, out: out.trim().slice(-2000), code: err?.code });
    });
  });
}
/** 带 token 的一次性 URL：http(s)://oauth2:<token>@host/path（不落盘） */
function authUrl(url, token) {
  if (!token) return url;
  const u = new URL(url);
  u.username = 'oauth2'; u.password = token;
  return u.toString();
}
const cleanUrl = (url) => { try { const u = new URL(url); u.username = ''; u.password = ''; return u.toString(); } catch { return String(url || ''); } };

export async function assetsStatus() {
  const d = assetsDir();
  if (!existsSync(join(d, '.git'))) return { exists: existsSync(d), git: false, dir: d };
  const [remote, head, dirty, conf] = await Promise.all([
    git(['-C', d, 'remote', 'get-url', 'origin']),
    git(['-C', d, 'log', '-1', '--format=%h %cd %s', '--date=format:%m-%d %H:%M']),
    git(['-C', d, 'status', '--porcelain']),
    git(['-C', d, 'config', '--get', 'myhi.tokenSecret']),
  ]);
  return { exists: true, git: true, dir: d, remote: cleanUrl(remote.out), head: head.ok ? head.out : '', dirty: dirty.ok && !!dirty.out, tokenSecret: conf.ok ? conf.out : '' };
}

export async function cloneAssets({ url, tokenSecret }) {
  url = String(url || '').trim();
  if (!/^https?:\/\/[^\s]+$/.test(url)) throw new Error('仓库地址要是 http(s) 开头的克隆地址（如 https://git.example.com/you/twin-assets.git）');
  if (/:\/\/[^/]*@/.test(url)) throw new Error('地址里别带账号密码，token 请选密钥库里的名字');
  const d = assetsDir();
  if (existsSync(d) && readdirSync(d).length) throw new Error(`${d} 已存在且不是空的；要换仓库先手动挪走它`);
  const token = tokenSecret ? secretValue(tokenSecret) : '';
  if (tokenSecret && !token) throw new Error(`密钥库里没有 ${tokenSecret}`);
  mkdirSync(twinDir(), { recursive: true, mode: 0o700 });
  const r = await git(['clone', authUrl(url, token), d], { scrub: [token] });
  if (!r.ok) { try { rmSync(d, { recursive: true, force: true }); } catch {} throw new Error('克隆失败：' + r.out); }
  // remote 里不留 token；记下用哪个密钥名，以后「拉取更新」接着用
  await git(['-C', d, 'remote', 'set-url', 'origin', url]);
  if (tokenSecret) await git(['-C', d, 'config', 'myhi.tokenSecret', tokenSecret]);
  if (!existsSync(join(d, '.myhi-twin-assets'))) return { ok: true, warn: '克隆好了，但仓库根目录没有 .myhi-twin-assets 标记文件，确认一下是不是分身资产仓库' };
  return { ok: true };
}

export async function pullAssets() {
  const st = await assetsStatus();
  if (!st.git) throw new Error('还没有资产仓库');
  const token = st.tokenSecret ? secretValue(st.tokenSecret) : '';
  if (st.tokenSecret && !token) throw new Error(`密钥库里没有 ${st.tokenSecret}`);
  const r = await git(['-C', st.dir, 'pull', '--ff-only', authUrl(st.remote, token), 'HEAD'], { scrub: [token] });
  if (!r.ok) throw new Error('拉取失败：' + r.out);
  return { ok: true, out: r.out.split('\n').slice(-3).join('\n') };
}

// ── 角色模板引导 ──
/**
 * 应用模板：没开启就先开启；回答 → 记忆（同标题的覆盖，不重复建）；勾选的推荐任务 → 定时任务（已存在的不覆盖，保留你改过的版本）
 * @param {{ templateId: string, name?: string, answers?: Record<string,string>, tasks?: string[] }} b
 */
export function applyTemplate(b = {}) {
  const tpl = b.templateId === 'custom' ? { id: 'custom', name: '自定义', questions: [], tasks: [] } : listTemplates().find((t) => t.id === b.templateId);
  if (!tpl) throw new Error('没有这个角色模板');
  const p = twinPaths();
  if (!existsSync(p.dir)) initTwin({ name: oneLine(b.name, 40) });
  updateTwinConfig((c) => {
    if (typeof b.name === 'string' && b.name.trim()) c.identity = { ...(c.identity || {}), name: oneLine(b.name, 40) };
    c.role = tpl.id;
  });
  // 记忆
  const mem = listMemory();
  const titleFile = new Map();
  for (const line of mem.index.split(/\r?\n/)) { const m = line.match(/^\s*[-*]\s*\[([^\]]*)\]\(([^)]+)\)/); if (m) titleFile.set(m[1], m[2]); }
  let wrote = 0;
  for (const q of tpl.questions || []) {
    const ans = String(b.answers?.[q.key] || '').trim();
    if (!ans) continue;
    const firstLine = ans.split(/[\r\n]+/)[0];
    const desc = oneLine(q.desc || (firstLine.length > 90 ? firstLine.slice(0, 90) + '…' : firstLine), 150);
    const file = titleFile.get(q.title);
    saveMemory({ file: file && existsSync(join(p.memory, file)) ? file : undefined, title: q.title, description: desc, type: q.type || 'project', body: ans });
    wrote++;
  }
  // 任务
  const existing = new Set(loadRawTasks().map((t) => t?.id));
  const added = [], skipped = [];
  for (const id of Array.isArray(b.tasks) ? b.tasks : []) {
    const t = (tpl.tasks || []).find((x) => x.id === id);
    if (!t) continue;
    if (existing.has(t.id)) { skipped.push(t.name); continue; }
    upsertTask({ id: t.id, name: t.name, cron: t.cron, at: t.at, prompt: t.prompt, enabled: true });
    added.push(t.name);
  }
  return { role: tpl.name, memory: wrote, added, skipped };
}
