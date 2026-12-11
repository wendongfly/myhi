// Word 预览里「✏️ 让 AI 改」的改前备份：交给 AI 之前由 myhi 自己把原文件存一份（不指望 AI 记得备份），
// 不满意一键撤销。存 ~/.myhi/file-bak/<会话 id>/<路径哈希>/<时间戳>.bak（0600），不放进项目目录、不污染 git。
// 每个文件留最近 KEEP 份；内容和最近一份相同就不重复存。撤销前先把当前版本也备份，撤销本身也能撤回。
import { readdirSync, copyFileSync, mkdirSync, statSync, readFileSync, rmSync, chmodSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { createHash } from 'crypto';

const KEEP = 10;
const root = () => join(homedir(), '.myhi', 'file-bak');
const dirOf = (sid, rel) => join(root(), String(sid).replace(/[^\w-]/g, '_'), createHash('sha1').update(rel).digest('hex').slice(0, 16));
const sha = (f) => createHash('sha1').update(readFileSync(f)).digest('hex');

/** 列出备份，新的在前：[{ at, size }] */
export function listBackups(sid, rel) {
  try {
    return readdirSync(dirOf(sid, rel)).filter((n) => /^\d+\.bak$/.test(n))
      .map((n) => ({ at: Number(n.slice(0, -4)), size: statSync(join(dirOf(sid, rel), n)).size }))
      .sort((a, b) => b.at - a.at);
  } catch { return []; }
}

/** 备份 target（rel 是它在任务目录里的相对路径，用来分组）。返回 { at, dup }，dup=和最近一份一样没重复存 */
export function backupFile(sid, rel, target) {
  const d = dirOf(sid, rel);
  mkdirSync(d, { recursive: true, mode: 0o700 });
  const list = listBackups(sid, rel);
  if (list[0]) {
    const last = join(d, list[0].at + '.bak');
    if (statSync(last).size === statSync(target).size && sha(last) === sha(target)) return { at: list[0].at, dup: true };
  }
  let at = Date.now();
  if (list[0] && at <= list[0].at) at = list[0].at + 1;
  const f = join(d, at + '.bak');
  copyFileSync(target, f);
  try { chmodSync(f, 0o600); } catch {}
  for (const x of listBackups(sid, rel).slice(KEEP)) { try { rmSync(join(d, x.at + '.bak'), { force: true }); } catch {} }
  return { at, dup: false };
}

/** 恢复到某个备份（先把当前版本备份）。返回 { ok, error? } */
export function restoreBackup(sid, rel, target, at) {
  const f = join(dirOf(sid, rel), Number(at) + '.bak');
  try { statSync(f); } catch { return { ok: false, error: '这个备份已经不在了' }; }
  try { statSync(target); backupFile(sid, rel, target); } catch {}
  copyFileSync(f, target);
  return { ok: true };
}
