// 任务目录能不能进：启动 claude / 终端前先查，进不去就给出看得懂的原因。
// 典型场景：第一次用 root 安装时建的任务目录在 /root 下，后来服务改成普通用户运行，进不去 /root →
// Node 只报一句 `spawn EACCES`（目录不存在时报 ENOENT，还会被误当成「Claude 没安装」）。
import { accessSync, constants } from 'fs';
import { homedir, userInfo } from 'os';

/** 能进入返回 ''，否则返回给用户看的原因 */
export function cwdProblem(cwd) {
  if (!cwd) return '';
  try {
    accessSync(cwd, constants.R_OK | constants.X_OK);
    return '';
  } catch (e) {
    if (e.code === 'ENOENT') return `任务目录 ${cwd} 不存在（可能已被删除或移动）。请在任务设置里改成存在的目录，或新建任务`;
    let who = '当前用户';
    try { who = userInfo().username; } catch {}
    return `运行 myhi 的用户（${who}）没有权限进入任务目录 ${cwd}`
      + (String(cwd).startsWith('/root') ? '。常见原因：这个任务是以前用 root 安装时建的' : '')
      + `。请在任务设置里把目录改到 ${homedir()} 下面（项目文件需要一起挪过去），或新建任务`;
  }
}
