# 更新日志 / Changelog

最新版本在上。This project follows the npm package versions of `@wendongfly/myhi`.

## 1.3.233 — 会话里只读打开 ~/.claude 下的文档 / Read-only docs under ~/.claude

- **链接**：AI 回复里 `~/.claude/...` 路径的 `~` 并进可点击的文件链接（以前只认会话目录里的相对路径，点了报「路径越界」）。
- **服务端**：`GET /api/files/:id/content` 对会话目录外、且在 `~/.claude` 下的 `.md/.markdown/.txt` 走只读通道（限定 `~/.claude` 子树 + `safePath` 防符号链接逃逸）；仅管理员；`settings.json`、`.credentials.json` 等非文档一律不放。
- **前端**：只读打开时隐藏编辑/保存；403 时提示「目录外只能看 ~/.claude 下的 md / txt」。**需重启 server**。

Read-only viewing of markdown/text files under ~/.claude linked in AI replies (plans, RFCs, global memory). Admin only, document types only, symlink-escape protected.

## 1.3.232 — 安装器避开 root 坑、草稿默认自动发送 / Installer root handling, auto-send drafts

- **Linux 安装器用 root 直接运行时，自动改用普通用户（默认 `myhi`）运行服务**：Claude Code 不允许 root 身份使用无人值守模式，服务以 root 运行时网页能打开、一发消息 AI 就退出。已有的 `/root/.myhi` 数据会迁过去，目录还在 `/root` 下的旧任务会列出来提示修改。可用 `MYHI_USER` 指定用户名，`MYHI_ALLOW_ROOT=1` 坚持用 root（AI 不可用）。用 sudo 或 WSL 安装器运行时行为不变。
- **安装器自动补装编译工具**：node-pty 在部分 Linux 上要现场编译，干净的系统缺 gcc / make 会安装失败，现在按发行版自动装。
- **任务目录进不去时说清原因**：以前只报 `spawn EACCES`，目录不存在时还会被误报成「Claude 没安装」；终端任务目录进不去时改在主目录打开并说明，不再从任务列表消失。
- **新建草稿默认自动发送**：AI 正忙时发的消息、草稿箱新写、首页「记一条」都默认在轮到时自动发出；AI 空闲时特意「存消息框内容」仍为手动。
- `myhi service uninstall` 按服务实际的用户清理 sudoers。
- **安装器放行 Claude 的 npm 作用域目录权限**：npm 以 root 安装时 `@anthropic-ai/*` 目录可能落成 700，root 手敲 `claude` 正常、服务用户 spawn 却报 `spawn EACCES`——现在装完自动 `chmod -R a+rX` 放行。
- 另新增 Windows 11 WSL Ubuntu 一键安装器（`installer/wsl/`：开 WSL + 装 Ubuntu + systemd + mirrored 网络 + 防火墙，可顺手复用 Linux 安装器装 myhi，详见 installer/wsl/README.md）。

Linux installer: when run directly as root it now creates a normal user (default `myhi`) to run the service, since Claude Code refuses unattended mode as root; it also installs build tools needed to compile node-pty. Clearer errors when a task directory is missing or not accessible. New drafts auto-send by default.

## 1.3.231 — 会话里直接显示图片 / Inline images in chat

- **AI 回复里提到的图片**：路径变成可点的链接，回复下方直接显示缩略图，点开看大图；文件不存在或在任务目录外时自动隐藏。
- **AI 用工具打开 / 截到的图片**：显示在工具调用下方（不用展开折叠的工具调用）。实时显示用工具结果里的图片数据，任务目录外的图也能看；刷新或换设备回放时按文件路径加载（限任务目录内）。
- **只是显示**：缩略图不进对话记录、不附到输入框，也不会作为下一轮发给模型的图片。

Images mentioned in AI replies, and images opened by tools (e.g. Read), are now shown inline as thumbnails. Display only — they are never attached to the next prompt.

- **新增 Windows 11 WSL Ubuntu 一键安装器**（installer/wsl/）：双击 .bat 开 WSL、装 Ubuntu、配 systemd 与 mirrored 网络（手机平板局域网直达）、防火墙放行，并可顺手复用 Linux 安装器把 myhi 装进 WSL（详见 installer/wsl/README.md）。

New one-click WSL Ubuntu installer for Windows 11 (installer/wsl/).

## 1.3.230 — 安全更新 / Security update

- **依赖漏洞修复**：升级 express 4.22.3、socket.io / socket.io-client 4.8.4、multer 2.5.0 及其间接依赖（engine.io、ws、socket.io-parser、body-parser、proxy-addr、qs、node-forge），`npm audit` 0 个漏洞。其中最要紧的是 Socket.IO 底层**无需登录**即可触发的拒绝服务；这些包虽列在 devDependencies，但会被打包进 `dist/` 随 npm 包发布，**建议所有用户升级**。
- **错误信息不再泄露服务器路径**：畸形或超大的请求体以前会返回带完整堆栈和服务器绝对路径的错误页，现在只返回简短说明，细节写服务端日志。

Dependency security fixes (Socket.IO / express / multer and transitive deps, including an unauthenticated Socket.IO denial of service) and no more stack traces in error responses. All users should upgrade.

（1.3.229 为内部构建调整，内容已包含在 1.3.228 的公开版本中。）

## 1.3.228 — 首次开源 / First public release

myhi 此前在内部使用和迭代，这是第一个公开版本。主要功能：

- **终端共享**：xterm.js 全功能终端 + 聊天式界面，多设备同时观看，一台设备独占输入，可接管 / 释放控制权。
- **Claude Code 集成**：网页 / 手机上和 AI 对话干活，审批方案和文件改动，插话、草稿排队自动接力，死循环熔断；可经兼容 Anthropic API 的网关使用其它模型，并按场景（主任务 / 计划 / 子代理 / 问一问 / 看图…）选模型。
- **敏感信息三层防护**：密钥以环境变量注入、输出兜底脱敏；隐私护栏把对话框里的敏感实体可逆地假名化后再发给模型，映射表只留本机，审计可导出。
- **多用户**：admin / operator / viewer 三级角色、成员绑定工作目录、独占模式、SSH 开发账号；管理后台 `/admin`。
- **工作台**：电脑端任务栏 + 分屏、文件面板（预览 / 编辑 / 上传 / 打包下载）、Git 一键提交推送、项目记忆管理、技能（命令）管理与分享、任务迁移打包。
- **可选功能**：出图（云端出图 + 文字比对 + 看图复核）、会议纪要（转写 + 区分发言人，按要求多次整理、按版本保存；AMR 录音可在浏览器播放）。需要兼容的网关 / 语音服务，见 [docs/gateway-api.md](docs/gateway-api.md)。
- **部署**：`npm i -g @wendongfly/myhi`；Windows / Linux 一键安装器，系统服务（开机自启），网页一键升级。

安全相关说明见 [SECURITY.md](SECURITY.md)。
