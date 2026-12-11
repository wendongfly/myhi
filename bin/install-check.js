// 升级后校验安装是否完整。npm 被中断、Windows 上文件被锁（EBUSY）、杀毒软件（360 等）拦截，
// 都会留下缺文件的半成品——带着它重启，新进程起不来，服务就挂了（测试机缺 dist/login.html 即此类）。
// server（网页升级）和 daemon（Windows 停服升级）共用。
import { existsSync, readFileSync, accessSync, statSync, constants as fsConstants } from 'fs';
import { userInfo } from 'os';
import { join, dirname, basename, resolve } from 'path';

export const REQUIRED_FILES = [
  'package.json', 'bin/myhi.js', 'bin/daemon.js',
  'dist/index.js', 'dist/lib',
  'dist/login.html', 'dist/index.html', 'dist/chat.html', 'dist/admin.html', 'dist/grid.html', 'dist/terminal.html',
];

// pkgRoot：@wendongfly/myhi 安装目录；expectVersion：期望装上的版本（不知道就不比）
export function checkInstall(pkgRoot, expectVersion) {
  const missing = REQUIRED_FILES.filter((f) => !existsSync(join(pkgRoot, f)));
  let version = null;
  try { version = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).version; } catch {}
  let error = null;
  if (missing.length) error = `安装不完整，缺少 ${missing.join('、')}（可能被杀毒软件拦截或安装被中断）`;
  else if (expectVersion && version !== expectVersion) error = `安装后版本是 ${version || '未知'}，不是期望的 ${expectVersion}（npm 可能装到了别的目录或镜像未同步）`;
  return { ok: !error, version, missing, error };
}

// 上次升级结果，落 ~/.myhi/upgrade-status.json：重启后的新进程（或 daemon 停服升级时）靠它把成败告诉网页
export function upgradeStatusFile(configDir) { return join(configDir, 'upgrade-status.json'); }

// ── 升级命令（server 网页升级、daemon 停服升级共用）────────────────────────
// 以前直接跑 PATH 里的 `npm install -g`：机器上装了不止一套 Node（典型：宿主启动器自带一套 Node，
// 系统另装了一套）时，PATH 里先找到的 npm 会把新版装进**它自己的**全局目录，而 myhi 从原目录重启
// → 永远还是旧版，网页报「npm 可能装到了别的目录」。现在：
//   ① 优先用和当前 myhi **同一套 Node** 自带的 npm（node 可执行文件旁边的 npm / npm.cmd）；
//   ② 用 --prefix 明确装回 myhi **当前所在**的全局目录，原地覆盖。
// 认不出全局安装布局（如开发时从源码目录跑）就不加 --prefix，行为同以前。

/** pkgRoot 所在的 npm 全局前缀；Windows：<prefix>\node_modules\@wendongfly\myhi，其他：<prefix>/lib/node_modules/@wendongfly/myhi */
export function globalPrefixOf(pkgRoot) {
  const r = resolve(pkgRoot);
  const nm = dirname(dirname(r));
  if (basename(dirname(r)) !== '@wendongfly' || basename(nm) !== 'node_modules') return null;
  if (process.platform === 'win32') return dirname(nm);
  return basename(dirname(nm)) === 'lib' ? dirname(dirname(nm)) : null;
}

// registry：本次用哪个下载源（见下面 upgradeCandidates）；装的是该源上的 latest
export function npmUpgradeCmd(pkgRoot, registry = REGISTRIES.official) {
  const win = process.platform === 'win32';
  const local = join(dirname(process.execPath), win ? 'npm.cmd' : 'npm');
  const npm = existsSync(local) ? `"${local}"` : (win ? 'npm.cmd' : 'npm');
  const prefix = globalPrefixOf(pkgRoot);
  return `${npm} install -g @wendongfly/myhi@latest --registry ${registry}${prefix ? ` --prefix "${prefix}"` : ''}`;
}

// ── 下载源：官方 / 国内镜像 自动兼容（myhi 升级、Claude 升级共用）──────────────
// 国内网络常连不上 / 很慢 registry.npmjs.org；而镜像同步有延迟（几分钟～几小时）。
// 「查新版」和「安装」必须对齐到同一个源，否则会「提示有新版、装上的却是旧版」。
// config.json 的 npmRegistry：auto（默认：先官方，连不上 / 装失败再国内镜像）/ official / mirror / 自定义 URL
export const REGISTRIES = { official: 'https://registry.npmjs.org', mirror: 'https://registry.npmmirror.com' };
export const registryName = (r) => r === REGISTRIES.official ? '官方源' : r === REGISTRIES.mirror ? '国内镜像' : r;

export function registryOrder(pref) {
  if (pref === 'official') return [REGISTRIES.official];
  if (pref === 'mirror') return [REGISTRIES.mirror];
  if (pref && /^https?:\/\//.test(pref)) return [String(pref).replace(/\/+$/, '')];
  return [REGISTRIES.official, REGISTRIES.mirror];
}

export async function fetchLatest(registry, pkg, ms = 8000) {
  try {
    const r = await fetch(`${registry}/${pkg}/latest`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
    return r.ok ? (await r.json()).version || null : null;
  } catch { return null; }
}

export function versionGt(a, b) {
  const pa = String(a || '').split(/[.-]/).map(Number), pb = String(b || '').split(/[.-]/).map(Number);
  for (let i = 0; i < 3; i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x > y; }
  return false;
}

/** 查最新版：按顺序问各源，第一个答上来的为准 → { version, registry } | null */
export async function latestVersion(pkg, pref) {
  for (const registry of registryOrder(pref)) {
    const version = await fetchLatest(registry, pkg);
    if (version) return { version, registry };
  }
  return null;
}

/**
 * 升级要尝试的源：比当前版本新的才算（镜像没同步到就跳过它）。
 * → { candidates: [{registry, version}], reachable: [...], note }
 *   candidates 为空时 note 说明原因：都连不上 / 已是最新 / 镜像还没同步
 */
export async function upgradeCandidates(pkg, current, pref) {
  const order = registryOrder(pref);
  const got = await Promise.all(order.map(async (registry) => ({ registry, version: await fetchLatest(registry, pkg) })));
  const reachable = got.filter((g) => g.version);
  const candidates = reachable.filter((g) => !current || versionGt(g.version, current));
  let note = null;
  if (!candidates.length) {
    if (!reachable.length) note = `${order.map(registryName).join('和')}${order.length > 1 ? '都' : ''}连不上，请检查网络（或在 设置 › 服务 › 升级下载源 换一个）`;
    else note = `已经是最新版本 ${current}` + (reachable.some((g) => g.registry !== REGISTRIES.official) && !reachable.some((g) => g.registry === REGISTRIES.official)
      ? '（官方源连不上，以国内镜像为准；镜像可能还没同步到最新，过一会儿再试）' : '');
  }
  return { candidates, reachable, note };
}


// ── Linux：服务用户没有写全局目录的权限时，经 root 所有的升级助手升级 ──────────────
// 典型：PVE 的 LXC / 云主机里以 root 跑安装器 → Node 和 myhi 装在 /usr（属于 root），服务却以普通用户 myhi 运行
// （Claude Code 不许 root 无人值守）。网页升级以 myhi 身份 npm install -g，写不进 /usr，必然 EACCES。
// 以前 sudoers 放行过 `npm install -g @wendongfly/myhi*`，但 * 能匹配空格、可追加任意包提权，已删。
// 现在：`myhi service upgrade-helper`（root）生成 /usr/local/sbin/myhi-upgrade（root:root 0755，npm 路径和安装目录写死），
// 只认 official / mirror 两个参数；sudoers 逐字放行这两条命令（不带通配符）。网页升级发现目录不可写就走 sudo -n 它。
export const UPGRADE_HELPER = '/usr/local/sbin/myhi-upgrade';
export const UPGRADE_SUDOERS = '/etc/sudoers.d/myhi-upgrade';

/** 当前身份能不能原地升级：@wendongfly 目录和 <prefix>/bin 都可写。认不出全局布局时返回 null（不判断） */
export function prefixWritable(pkgRoot) {
  const prefix = globalPrefixOf(pkgRoot);
  if (!prefix) return null;
  const dirs = [dirname(resolve(pkgRoot)), process.platform === 'win32' ? prefix : join(prefix, 'bin')];
  try { for (const d of dirs) accessSync(d, fsConstants.W_OK); return true; } catch { return false; }
}

/** 升级助手脚本内容。npm：和 myhi 同一套 Node 的 npm 绝对路径；prefix：myhi 所在全局目录 */
export function upgradeHelperScript({ npm, prefix }) {
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  return `#!/bin/sh
# myhi 网页升级助手（由 myhi service upgrade-helper 生成，root 所有，勿改权限）。
# 只能把 @wendongfly/myhi 升到官方源 / 国内镜像上的最新版，装回 ${prefix}。
set -e
case "$1" in
  official) REG=${REGISTRIES.official} ;;
  mirror) REG=${REGISTRIES.mirror} ;;
  *) echo "用法: myhi-upgrade official|mirror" >&2; exit 2 ;;
esac
NPM=${q(npm)}
PREFIX=${q(prefix)}
export PATH="$(dirname "$NPM"):/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export HOME=/root
# sudo 会清掉环境变量：代理只从安装时 root 写下的 /etc/myhi/myhi.env 里取（按行读，不执行）
if [ -r /etc/myhi/myhi.env ]; then
  while IFS='=' read -r k v; do
    case "$k" in HTTP_PROXY|HTTPS_PROXY|http_proxy|https_proxy|NO_PROXY|no_proxy) export "$k=$v" ;; esac
  done < /etc/myhi/myhi.env
fi
"$NPM" install -g @wendongfly/myhi@latest --registry "$REG" --prefix "$PREFIX" --allow-scripts=@wendongfly/myhi,node-pty \\
  || "$NPM" install -g @wendongfly/myhi@latest --registry "$REG" --prefix "$PREFIX"
`;
}

/** 网页升级要执行的命令：能直接写就 npm；写不了但装了助手就 sudo -n 助手；都不行返回 null */
export function upgradeCommandFor(pkgRoot, registry) {
  const w = prefixWritable(pkgRoot);
  if (w !== false || process.platform === 'win32') return npmUpgradeCmd(pkgRoot, registry);
  const arg = registry === REGISTRIES.official ? 'official' : registry === REGISTRIES.mirror ? 'mirror' : null;
  if (arg && existsSync(UPGRADE_HELPER)) return `sudo -n ${UPGRADE_HELPER} ${arg}`;
  return null;
}

/** 写不了又没助手时给用户的一次性修复说明 */
export function noPermissionHint(pkgRoot) {
  const prefix = globalPrefixOf(pkgRoot) || '';
  let user = '', owner = '';
  try { user = userInfo().username; } catch {}
  try { const uid = statSync(dirname(resolve(pkgRoot))).uid; owner = uid === 0 ? 'root' : `uid ${uid}`; } catch {}
  const root = 'sudo ';
  return `myhi 以用户「${user || '当前用户'}」运行，但装在 ${prefix}${owner ? `（属于 ${owner}）` : ''}，网页没有权限升级（npm 报 EACCES）。\n` +
    `一次性修复：登录这台机器，用 root 执行下面三行（root 登录的话去掉 sudo）——既升到最新版，也装好升级助手，以后网页一键升级就能用：\n` +
    `  ${root}npm i -g @wendongfly/myhi@latest --registry ${REGISTRIES.mirror}\n` +
    `  ${root}myhi service upgrade-helper\n` +
    `  ${root}systemctl restart myhi`;
}
