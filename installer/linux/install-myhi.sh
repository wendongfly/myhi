#!/usr/bin/env bash
# myhi Linux 一键安装器（对应 Windows 的 install-myhi.ps1）
# 作用：装成 systemd 服务（开机自启、以当前用户身份运行），一条命令完成：
#   1) 检测/安装 Node ≥18（apt/dnf 优先 NodeSource，退回发行版源；Alpine/Arch 直装）；
#   2) 停掉可能在跑的 myhi（升级路径，顺手释放文件）；
#   3) npm 装/更新 myhi（--allow-scripts 放行 node-pty 原生模块）；
#   4) 装 Claude CLI（myhi 的 AI 引擎）并校验，坏了自动补装平台原生二进制包；
#   5) 若本目录随附 gateway.json（管理员预置），部署到 ~/.myhi/，AI 开箱即用；
#   6) sudo myhi service install 注册 systemd 服务（sudoers 放行重启；服务用户写不了安装目录时装网页升级助手）；
#   7) 防火墙放行端口（ufw/firewalld，仅在活跃时动）；
#   8) 打印访问地址与首次密码位置。
# 用法：普通用户运行（需要 sudo 权限）：bash install-myhi.sh
#   也可以直接用 root 运行：会自动建普通用户（默认 myhi）来跑服务——Claude Code 不允许 root 身份使用
#   无人值守模式，服务若以 root 运行，AI 一发消息就退出。
#   环境变量：MYHI_VERSION=1.3.213 指定版本（默认 latest）；PORT=13000 换端口；SKIP_CLAUDE=1 跳过 Claude CLI；
#             MYHI_USER=xxx 指定 root 运行时新建 / 使用的服务用户（默认 myhi）；MYHI_ALLOW_ROOT=1 坚持以 root 运行（AI 不可用）。
# 幂等：重复运行 = 升级（先停服务再 npm i -g 再拉起）。
set -u

MYHI_PKG="@wendongfly/myhi@${MYHI_VERSION:-latest}"
PORT="${PORT:-12300}"
SKIP_CLAUDE="${SKIP_CLAUDE:-0}"

c_info=$'\033[36m'; c_ok=$'\033[32m'; c_warn=$'\033[33m'; c_end=$'\033[0m'
[[ -t 1 ]] || { c_info=''; c_ok=''; c_warn=''; c_end=''; }
info() { printf '%s[myhi]%s %s\n' "$c_info" "$c_end" "$*"; }
ok()   { printf '%s[OK]%s  %s\n' "$c_ok" "$c_end" "$*"; }
warn() { printf '%s[!]%s   %s\n' "$c_warn" "$c_end" "$*"; }
die()  { warn "安装失败：$*"; exit 1; }

# ---------- 0) 环境：Linux / sudo / 真实用户 ----------
[[ "$(uname -s)" == "Linux" ]] || die "本安装器仅支持 Linux（Windows 请用 installer/ 里的 .bat）"
REAL_USER="${SUDO_USER:-$(id -un)}"
REAL_HOME="$(getent passwd "$REAL_USER" | cut -d: -f6 || true)"
[[ -n "$REAL_HOME" ]] || REAL_HOME="/home/$REAL_USER"
SUDO=""
if [[ "$(id -u)" != "0" ]]; then
  command -v sudo >/dev/null 2>&1 || die "需要 root 权限，且系统没有 sudo——请用 root 运行"
  SUDO="sudo"
fi
as_root() { if [[ -n "$SUDO" ]]; then $SUDO "$@"; else "$@"; fi; }
ORIG_HOME="$REAL_HOME"   # 下面若从 root 换成普通用户，旧的 /root/.myhi 里可能还有在跑的 daemon / 数据

# ---------- 0b) 不以 root 身份运行 myhi 服务 ----------
# Claude Code 拒绝在 root / sudo 身份下使用 --dangerously-skip-permissions，而 myhi 无人值守必须用它：
# 服务若装成 User=root，网页能打开、终端能用，一发消息 AI 就「异常退出 (code 1)」。
# 直接以 root 运行本脚本（不是 sudo）时，默认建一个普通用户来运行服务（只给它重启 / 停止 myhi 服务的 sudo 权限，
# 由 myhi service install 配置），并把 /root/.myhi 里已有的数据迁过去。
SVC_SWITCHED=0
if [[ "$REAL_USER" == "root" ]]; then
  if [[ "${MYHI_ALLOW_ROOT:-0}" == "1" ]]; then
    warn "MYHI_ALLOW_ROOT=1：服务将以 root 运行——Claude Code 不允许 root 使用无人值守模式，AI 功能将不可用"
  else
    SVC_USER="${MYHI_USER:-myhi}"
    warn "检测到以 root 运行。Claude Code 不允许 root 身份使用无人值守模式，服务以 root 运行时 AI 用不了。"
    if [[ -t 0 && -z "${MYHI_USER:-}" ]]; then
      read -r -p "    将新建（或使用已有的）普通用户来运行 myhi，用户名 [myhi]（直接回车即可）：" ANS || true
      [[ -n "${ANS:-}" ]] && SVC_USER="$ANS"
    fi
    [[ "$SVC_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "用户名不合法：$SVC_USER（小写字母开头，只含小写字母、数字、_、-）"
    [[ "$SVC_USER" != "root" ]] || die "服务用户不能是 root（坚持用 root 请设 MYHI_ALLOW_ROOT=1）"
    if id -u "$SVC_USER" >/dev/null 2>&1; then
      ok "使用已有用户：$SVC_USER"
    else
      if command -v useradd >/dev/null 2>&1; then
        useradd -m -s /bin/bash "$SVC_USER" 2>/dev/null || useradd -m "$SVC_USER" || die "创建用户 $SVC_USER 失败"
      elif command -v adduser >/dev/null 2>&1; then
        adduser -D "$SVC_USER" >/dev/null 2>&1 || adduser --disabled-password --gecos "" "$SVC_USER" >/dev/null || die "创建用户 $SVC_USER 失败"
      else
        die "系统没有 useradd / adduser，请先手动建一个普通用户，再用它 sudo 运行本脚本"
      fi
      ok "已创建用户 $SVC_USER（不设密码，也不需要：网页使用用不到它；维护时 root 执行 su - $SVC_USER 即可进入）"
    fi
    REAL_USER="$SVC_USER"
    REAL_HOME="$(getent passwd "$REAL_USER" | cut -d: -f6 || true)"
    [[ -n "$REAL_HOME" && "$REAL_HOME" != "/" ]] || die "找不到用户 $REAL_USER 的主目录"
    if [[ ! -d "$REAL_HOME" ]]; then   # 已有的系统账户可能没有主目录（useradd -M）：myhi 的数据要放在它下面
      mkdir -p "$REAL_HOME" && chown "$REAL_USER:" "$REAL_HOME" && chmod 750 "$REAL_HOME" || die "无法创建 $REAL_HOME"
      ok "已为 $REAL_USER 创建主目录 $REAL_HOME"
    fi
    # root 下已有的 myhi 数据（管理密码、网关配置、会话记录）迁到新用户下；新用户已有数据就不覆盖
    if [[ -d "$ORIG_HOME/.myhi" && ! -e "$REAL_HOME/.myhi" ]]; then
      cp -a "$ORIG_HOME/.myhi" "$REAL_HOME/" && chown -R "$REAL_USER:" "$REAL_HOME/.myhi" \
        && ok "已把 $ORIG_HOME/.myhi 迁到 $REAL_HOME/.myhi（原目录保留）"
    fi
    SVC_SWITCHED=1
  fi
fi

# ---------- 1) Node ≥ 18 ----------
node_major() { node -v 2>/dev/null | sed 's/^v\([0-9]*\).*/\1/' | grep -E '^[0-9]+$' || echo 0; }
fetch() { # fetch <url> —— curl/wget 自动选择
  if command -v curl >/dev/null 2>&1; then curl -fsSL "$1";
  elif command -v wget >/dev/null 2>&1; then wget -qO- "$1";
  else echo ""; fi
}
ensure_node() {
  if command -v node >/dev/null 2>&1; then return 0; fi
  warn "未检测到 Node.js，尝试自动安装（apt/dnf 优先 NodeSource 22.x，退回发行版源）..."
  if command -v apt-get >/dev/null 2>&1; then
    fetch https://deb.nodesource.com/setup_22.x | as_root bash - >/dev/null 2>&1 \
      && as_root apt-get install -y nodejs >/dev/null 2>&1
    if ! command -v node >/dev/null 2>&1; then
      as_root apt-get update -qq >/dev/null 2>&1
      as_root apt-get install -y nodejs npm >/dev/null 2>&1 || true
    fi
  elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
    local pm; command -v dnf >/dev/null 2>&1 && pm=dnf || pm=yum
    fetch https://rpm.nodesource.com/setup_22.x | as_root bash - >/dev/null 2>&1 \
      && as_root "$pm" install -y nodejs >/dev/null 2>&1
    command -v node >/dev/null 2>&1 || as_root "$pm" install -y nodejs npm >/dev/null 2>&1 || true
  elif command -v apk >/dev/null 2>&1; then
    as_root apk add --no-cache nodejs npm >/dev/null 2>&1 || true
  elif command -v pacman >/dev/null 2>&1; then
    as_root pacman -S --noconfirm nodejs npm >/dev/null 2>&1 || true
  fi
  command -v node >/dev/null 2>&1 \
    || die "无法自动安装 Node.js。请手动装 Node 18+（https://nodejs.org 或发行版源）后重跑本脚本"
}
ensure_node
[[ "$(node_major)" -ge 18 ]] || die "Node 版本太旧（$(node -v)，需 ≥18）。请升级后重跑"
ok "Node: $(node -v)  ($(command -v node))"

# ---------- 1b) 编译工具（node-pty 在部分 Linux 上要现场编译）----------
# node-pty 的 npm 包不一定带当前平台的预编译文件（如 1.1.0 只带 darwin / win32），Linux 上会走 node-gyp
# 现场编译，需要 make / g++ / python3。干净的 Debian / Ubuntu / LXC 默认没有 → npm 安装 code 1 失败
ensure_build_tools() {
  local miss=() t
  for t in make g++ python3; do command -v "$t" >/dev/null 2>&1 || miss+=("$t"); done
  [[ ${#miss[@]} -eq 0 ]] && return 0
  info "缺少编译工具（${miss[*]}），node-pty 可能需要现场编译，自动安装..."
  if command -v apt-get >/dev/null 2>&1; then
    as_root apt-get update -qq >/dev/null 2>&1
    as_root apt-get install -y build-essential python3 >/dev/null 2>&1 || true
  elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
    local pm; command -v dnf >/dev/null 2>&1 && pm=dnf || pm=yum
    as_root "$pm" install -y gcc gcc-c++ make python3 >/dev/null 2>&1 || true
  elif command -v apk >/dev/null 2>&1; then
    as_root apk add --no-cache build-base python3 linux-headers >/dev/null 2>&1 || true
  elif command -v pacman >/dev/null 2>&1; then
    as_root pacman -S --needed --noconfirm base-devel python >/dev/null 2>&1 || true
  fi
  miss=(); for t in make g++ python3; do command -v "$t" >/dev/null 2>&1 || miss+=("$t"); done
  if [[ ${#miss[@]} -eq 0 ]]; then ok "编译工具已就绪（make / g++ / python3）"
  else warn "仍缺少 ${miss[*]}：若下面 npm 安装报 node-pty / node-gyp 错误，请先手动安装编译工具（Debian/Ubuntu：apt install build-essential）"; fi
}
ensure_build_tools

# ---------- 2) 停掉可能在跑的 myhi（升级路径）----------
if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files 2>/dev/null | grep -q '^myhi\.service'; then
  info "停止正在运行的 myhi 服务..."
  as_root systemctl stop myhi.service >/dev/null 2>&1 || true
fi
for H in "$REAL_HOME" "$ORIG_HOME"; do   # 从 root 换成普通用户时，root 下可能还有一个在跑
  DAEMON_PID_FILE="$H/.myhi/daemon.pid"
  [[ -f "$DAEMON_PID_FILE" ]] || continue
  DPID="$(tr -dc '0-9' < "$DAEMON_PID_FILE")"
  if [[ -n "$DPID" ]] && kill -0 "$DPID" 2>/dev/null; then
    info "停掉手动启动的 daemon (PID $DPID)..."
    as_root kill "$DPID" 2>/dev/null || true; sleep 2
    kill -0 "$DPID" 2>/dev/null && as_root kill -9 "$DPID" 2>/dev/null || true
  fi
  [[ "$H" == "$ORIG_HOME" ]] && break
done

# ---------- 3) npm 装/更新 myhi ----------
# 先按当前用户装（nvm/用户级 prefix 直接成功）；失败（系统级 prefix 无写权限）再用 sudo 重试。
# --allow-scripts：新版 npm 默认拦「包安装脚本」，node-pty 靠它放置原生 pty.node（终端核心）；
# 老版本 npm 不认此值只当普通 config、脚本本就默认执行，两种 npm 都 OK。
npmi() { # $1=包名
  npm install -g "$1" --allow-scripts=@wendongfly/myhi,node-pty 2>&1 \
    || npm install -g "$1" 2>&1
}
info "安装/更新 myhi（npm i -g $MYHI_PKG，稍候）..."
if ! npmi "$MYHI_PKG"; then
  if [[ -z "$SUDO" ]]; then die "npm 安装失败"; fi
  warn "普通用户安装失败（多半是系统级 prefix 无写权限），改用 sudo 重试..."
  $SUDO npm install -g "$MYHI_PKG" --allow-scripts=@wendongfly/myhi,node-pty 2>&1 \
    || $SUDO npm install -g "$MYHI_PKG" 2>&1 \
    || die "npm 安装失败"
fi

# ---------- 3b) Claude CLI（myhi 的 AI 引擎）----------
claude_ver() { claude --version 2>&1 | head -1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' || true; }
if [[ "$SKIP_CLAUDE" != "1" ]]; then
  info "安装/更新 Claude CLI（npm i -g @anthropic-ai/claude-code@latest，稍候）..."
  if ! npmi "@anthropic-ai/claude-code@latest"; then
    if [[ -n "$SUDO" ]]; then $SUDO npm install -g "@anthropic-ai/claude-code@latest" >/dev/null 2>&1 || true; fi
  fi
  # 校验 claude 真能跑：claude-code 2.x 是平台原生二进制，其平台包(optionalDependencies，
  # 如 @anthropic-ai/claude-code-linux-x64)可能在安装时【静默失败】没装上 → bin/claude 只剩
  # 500B 报错占位 → 用时才发现坏。故装完立即验证，坏了【自动补装对应平台包】自愈。
  CV="$(claude_ver)"
  if [[ -z "$CV" ]]; then
    warn "Claude 原生二进制缺失（平台包静默失败），补装平台包..."
    NPM_ROOT="$(npm root -g 2>/dev/null)"
    CC_PKG_JSON="$NPM_ROOT/@anthropic-ai/claude-code/package.json"
    if [[ -f "$CC_PKG_JSON" ]]; then
      PLATFORM_PKG="$(node -e '
        const os = require("os"), fs = require("fs"), cp = require("child_process");
        const arch = { x64: "x64", arm64: "arm64" }[os.arch()] || os.arch();
        let ldd = "";
        try { ldd = cp.execSync("ldd --version 2>&1 || true", { encoding: "utf8" }); } catch (e) { ldd = "" + (e.stdout || ""); }
        const musl = ldd.includes("musl") || fs.existsSync("/etc/alpine-release");
        const deps = require(process.argv[1]).optionalDependencies || {};
        const names = Object.keys(deps);
        const pick = (musl && names.find(n => n.includes("-musl-"))) || names.find(n => n.endsWith(os.platform() + "-" + arch)) || "";
        console.log(pick);
      ' "$CC_PKG_JSON" 2>/dev/null || true)"
      CC_VER="$(node -p "require(process.argv[1]).version" "$CC_PKG_JSON" 2>/dev/null || echo latest)"
      if [[ -n "$PLATFORM_PKG" ]]; then
        info "补装 $PLATFORM_PKG@$CC_VER ..."
        npm install -g "$PLATFORM_PKG@$CC_VER" 2>&1 >/dev/null \
          || { [[ -n "$SUDO" ]] && $SUDO npm install -g "$PLATFORM_PKG@$CC_VER" >/dev/null 2>&1; } \
          || true
        CV="$(claude_ver)"
      else
        warn "未能从 optionalDependencies 里定位平台包，请手动补装（claude --version 验证）"
      fi
    fi
  fi
  # 不因 claude 装失败而中断整体部署（可事后手动补）
  if [[ -n "$CV" ]]; then ok "Claude CLI 可用：v$CV"; else warn "Claude CLI 仍不可用，请事后排查：claude --version"; fi
  # 作用域目录权限坑：npm 以 root 安装时 @anthropic-ai/* 目录可能落成 700——root 能执行、
  # 服务用户 spawn /usr/bin/claude 会 EACCES（命令行 root 下手敲正常，容易漏诊）。放行目录执行位。
  CLAUDE_NPM_ROOT="$(npm root -g 2>/dev/null)"
  if [[ -n "$CLAUDE_NPM_ROOT" && -d "$CLAUDE_NPM_ROOT/@anthropic-ai/claude-code" ]]; then
    chmod -R a+rX "$CLAUDE_NPM_ROOT/@anthropic-ai" 2>/dev/null || true
    ok "已放行 $CLAUDE_NPM_ROOT/@anthropic-ai 的目录执行位（防服务用户 EACCES）"
  fi
fi

# ---------- 4) 定位 myhi 可执行文件 ----------
MYHI_BIN="$(command -v myhi || true)"
[[ -n "$MYHI_BIN" ]] || MYHI_BIN="/usr/local/bin/myhi"
[[ -x "$MYHI_BIN" ]] || die "未找到 myhi 可执行文件（$MYHI_BIN）"
ok "myhi: $("$MYHI_BIN" -v 2>/dev/null || echo "$MYHI_BIN")  ($MYHI_BIN)"

# ---------- 5) AI 网关配置（批量部署预置）----------
# gateway.json 含密钥：只在部署包/本机之间流转，绝不进 git（见 README）。
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "$SCRIPT_DIR/gateway.json" ]]; then
  if [[ "$(id -u)" == "0" ]]; then
    install -d -o "$REAL_USER" -m 700 "$REAL_HOME/.myhi" 2>/dev/null || mkdir -p "$REAL_HOME/.myhi"
    cp "$SCRIPT_DIR/gateway.json" "$REAL_HOME/.myhi/gateway.json"
    chown "$REAL_USER" "$REAL_HOME/.myhi/gateway.json" 2>/dev/null || true
  else
    mkdir -p "$REAL_HOME/.myhi"
    cp "$SCRIPT_DIR/gateway.json" "$REAL_HOME/.myhi/gateway.json"
  fi
  chmod 600 "$REAL_HOME/.myhi/gateway.json" 2>/dev/null || true
  ok "已部署 AI 网关配置（gateway.json → $REAL_HOME/.myhi/，AI 开箱即用）"
else
  warn "未随附 gateway.json：AI 需在 $REAL_HOME/.myhi/gateway.json 填 {\"baseUrl\":...,\"apiKey\":...}（或网页里配）才能用"
fi

# ---------- 6) systemd 服务（开机自启，以真实用户身份运行）----------
# myhi service install 用 SUDO_USER 定服务用户；PORT 透传写进 unit。
if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
  info "注册 systemd 服务（myhi.service，开机自启）..."
  if [[ -n "$SUDO" ]]; then $SUDO env PORT="$PORT" "$MYHI_BIN" service install;
  elif [[ "$SVC_SWITCHED" == "1" ]]; then env PORT="$PORT" SUDO_USER="$REAL_USER" "$MYHI_BIN" service install;   # 服务装成 User=$REAL_USER
  else env PORT="$PORT" "$MYHI_BIN" service install; fi
  if [[ $? -eq 0 ]]; then
    ok "服务已启动并设为开机自启（systemctl status myhi / journalctl -u myhi -f）"
  else
    warn "myhi service install 未成功，尝试直接拉起..."
    as_root "$MYHI_BIN" -d >/dev/null 2>&1 || true
  fi
else
  # 容器 / 无 systemd 环境：以真实用户身份后台拉起，无开机自启（局限，如实告知）
  warn "本机无 systemd：只后台启动，不设开机自启（容器环境通常也没关系）"
  if [[ "$(id -u)" == "0" && "$REAL_USER" != "root" ]]; then
    command -v runuser >/dev/null 2>&1 && runuser -u "$REAL_USER" -- "$MYHI_BIN" -d >/dev/null 2>&1 &
  else
    "$MYHI_BIN" -d >/dev/null 2>&1 &
  fi
fi

# ---------- 7) 防火墙 best-effort（仅在活跃时动，端口 = PORT 与 PORT+1）----------
P2="$((PORT + 1))"
if command -v ufw >/dev/null 2>&1; then
  if $SUDO ufw status 2>/dev/null | grep -q "Status: active"; then
    $SUDO ufw allow "$PORT/tcp" >/dev/null 2>&1 && $SUDO ufw allow "$P2/tcp" >/dev/null 2>&1 \
      && ok "ufw 已放行 $PORT/$P2（局域网手机/平板可访问）"
  fi
elif command -v firewall-cmd >/dev/null 2>&1; then
  if $SUDO firewall-cmd --state >/dev/null 2>&1; then
    $SUDO firewall-cmd --permanent --add-port="$PORT/tcp" --add-port="$P2/tcp" >/dev/null 2>&1 \
      && $SUDO firewall-cmd --reload >/dev/null 2>&1 \
      && ok "firewalld 已放行 $PORT/$P2（局域网手机/平板可访问）"
  fi
fi

# ---------- 8) 收尾 ----------
LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
[[ -n "$LAN_IP" ]] && URL="https://$LAN_IP:$PORT" || URL="https://localhost:$PORT"
echo ""
info "访问地址：$URL   （首次有自签证书警告，浏览器点『高级 → 继续前往』）"
info "首次密码见：$REAL_HOME/.myhi/password"
if [[ "$SVC_SWITCHED" == "1" ]]; then
  info "服务以普通用户 $REAL_USER 运行（数据目录 $REAL_HOME/.myhi）；维护时 root 执行：su - $REAL_USER"
  # 从 root 迁过来的任务，目录可能还在 /root 下：新用户进不去，一发消息就报 spawn EACCES
  OLD_TASKS="$(node -e '
    const [f, home] = process.argv.slice(1);
    let a = []; try { a = JSON.parse(require("fs").readFileSync(f, "utf8")); } catch {}
    if (!Array.isArray(a)) a = a.sessions || [];
    for (const s of a) { const c = String(s.cwd || ""); if (c === home || c.startsWith(home + "/")) console.log("      · " + (s.title || s.id) + "  →  " + c); }
  ' "$REAL_HOME/.myhi/sessions.json" "$ORIG_HOME" 2>/dev/null || true)"
  if [[ -n "$OLD_TASKS" ]]; then
    warn "下面这些任务的目录在 $ORIG_HOME 下，$REAL_USER 用户进不去（发消息会报权限错误）："
    printf '%s\n' "$OLD_TASKS"
    warn "请在网页里打开这些任务，把目录改到 $REAL_HOME 下面（项目文件先挪过去：cp -a $ORIG_HOME/项目 $REAL_HOME/ && chown -R $REAL_USER: $REAL_HOME/项目），或者新建任务"
  fi
  if [[ -d "$ORIG_HOME/.claude" && ! -d "$REAL_HOME/.claude" ]]; then
    warn "你之前在 root 下用过 Claude（$ORIG_HOME/.claude）。若用的是 Claude 账号登录（不是网关），请以 $REAL_USER 重新登录一次：su - $REAL_USER -c claude"
  fi
fi
info "升级：网页点「更新」横幅，或重跑本脚本（幂等 = 干净升级）"
ok  "安装完成！"
