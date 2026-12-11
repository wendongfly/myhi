# 更新日志 / Changelog

最新版本在上。This project follows the npm package versions of `@wendongfly/myhi`.

## 1.3.243 — 长回复要点 / 朗读 + 多项升级修复 / Reply key points & read-aloud, upgrade fixes

- **长回复「✨ 要点」**：超过约 500 字的 AI 回复下方出按钮，用「问一问」的场景模型压成 3～6 条要点，显示在回复最上方；不进当前会话、按内容缓存在浏览器里，刷新 / 回放直接显示不重复花钱。
- **「🔊 朗读」**：浏览器自带语音合成（不上传、不花钱），按句切块念，代码块和链接略过；要点框里可只念要点。
- **md 预览「📄 复制全部」**：文件查看 / 编辑窗口一键复制全文（含未保存的修改）。
- **问答弹窗**：没有选项的问题可以直接填写；标了多选的题按复选处理。
- **非 root 服务的网页升级**（如 LXC 容器里用 systemd 服务用户运行）：服务用户写不了全局 npm 目录时，走 root 拥有、只接受固定参数的升级助手 + 一条 sudoers 免密；`myhi service install` 自动配置，已装的机器执行一次 `sudo myhi service upgrade-helper`。没有助手时，升级失败会直接给出手工修复命令。
- **切到不可用的模型自动退回**原模型并说明原因。
- **Windows 升级失败自动回滚**：daemon 升级前备份安装目录、清理上次残留、结束仍占用安装目录的进程；npm 失败导致安装不完整时从备份恢复。
- **纪要 / 出图页**：断线时自动重试，删除重试后 404 视为已删除。

Long replies get an on-demand key-points digest and browser read-aloud; "copy all" in the file viewer; free-text and multi-select answers in the question dialog; web upgrade for non-root service installs; automatic fallback when a selected model is unavailable; Windows upgrade rollback; retries in the minutes / studio pages. **需重启 server / restart required.**

## 1.3.242 — 问一问历史 / 收藏 + Word 预览与「让 AI 改」/ Ask history, Word preview & AI edit

- **问一问 / 解释的历史和收藏**：存服务端 `~/.myhi/asides/`（0600，按人分开），普通 30 天 + 每人 200 段滚动清理，⭐ 收藏永久；可接着追问、搜索；迁移包会带上自己的收藏。
- **Word 预览**：文件面板里 .docx 直接预览（docx-preview + jszip，首次打开 Word 才加载）。
- **让 AI 改 Word**：选中一段写要求，交给当前任务的 AI 用 python-docx 直接改原文件、保留格式；改前自动备份到 `~/.myhi/file-bak/`（每文件 10 份），「↩ 撤销」可任选一版恢复。
- **手机选中工具条**避开系统的复制菜单，不再被挡住。

Ask/explain history with favorites; in-browser .docx preview; let the AI edit a Word file in place with automatic backups and undo. **需重启 server / restart required.**

## 1.3.240 — 两台 myhi 直接互传迁移包 / Direct transfer between two myhi servers

- **迁移码**：任务 ⋯ →「迁移到另一台 myhi」/「打包全部任务」里点「🔗 生成迁移码」，源机先把迁移包打到本机暂存；迁移码 = 地址候选 + 一次性票据 + HTTPS 证书指纹，源机页面可看打包 / 拉取进度、可作废。
- **目标机自己去拉**：「新建任务 › 📦 从迁移包导入」粘贴迁移码，服务端并发探测地址、8MB 分段 4 路并发 Range 拉取，断线从断点续传，拉完校验 sha256，之后走原有导入流程。不再经浏览器下载再上传，高延迟链路上明显更快。
- **安全**：票据 2 小时有效、拉完作废；HTTPS 先核对证书指纹，通过后才发送票据（自签证书也防中间人）。原下载 / 上传方式保留，两台网络不通时照用。

Two myhi servers that can reach each other (LAN / Tailscale) can now transfer a migration pack directly: generate a one-time code on the source, paste it on the target, and the target pulls the pack in parallel ranged chunks with resume and sha256 verification (certificate-pinned over HTTPS). Both servers need this version. **需重启 server / restart required.**

## 1.3.239 — server 重启不再把大家踢回登录页 / Logins survive server restarts

- **登录状态落盘** `~/.myhi/logins.json`（0600）：升级 / 崩溃后被 daemon 拉起时，未过期（7 天）的登录自动恢复；启动令牌和一次性扫码令牌不保存。
- **纪要页 / 出图页不再误判登录过期**：只有 401 或确实被转到登录页才跳转。
- **退出诊断**：server 退出时记录退出码和原因、未捕获异常记完整调用栈；daemon 日志时间戳改为带日期的本地时间。

Login sessions are persisted so a server restart no longer logs everyone out; better exit diagnostics in logs. **需重启 server / restart required.**

## 1.3.238 — AI 任务闲置自动休眠 + 对话记录保留天数 / Idle hibernate & retention

- **休眠 ≠ 终止**：新「休眠」只结束 claude 进程释放内存，任务 / 聊天记录 / 设置 / 标签全保留，下一条消息自动 `--resume` 接上原对话；「终止」仍是从列表删除。背景：AI 会话两轮之间 claude 进程常挂（实测 6 进程 69 小时 1.1GB）。
- **自动休眠**：config.json `idleHibernateHours`（默认关，>0 生效），server 定期把闲置超时的 AI 会话转休眠。
- **AI 对话记录保留天数**：可调天数写进 `~/.claude/settings.json`（Claude Code 自身的 `cleanupPeriodDays`，改前备份、终端里直接用的 claude 也生效），任务列表会提示「再过 N 天不用，AI 会忘记这段对话」。
- **终止文案改准确**：确认弹窗写清「终止」会删什么、怎么恢复。

Idle AI sessions now hibernate (free the claude process, keep task & transcript, auto-resume on next message), with optional auto-hibernate after N idle hours and transcript retention days. **需重启 server**。改：`src/agent.js` `src/server.js` `public/index.html`

## 1.3.237 — 会议纪要不全、不按要求整理 / Minutes truncation fix

四个叠加的根因：① 走网关时单次输出上限写死 8000，长纪要写到一半就停，代码不看 `stop_reason / finish_reason` 把半截当整篇存——现在**续写直到真正结束**；② 逐字稿 >1.5 万字先按 12000 字分段压缩再汇总、超 15 万字直接截尾——改为**完整分段送整理**不丢细节；③ 分段提炼时没带使用人的整理要求——现在每段都带上；④ 要求放提示词开头易被后半段指令冲淡——移到更稳的位置。

Minutes: raise the hardcoded 8000-token gateway output cap and continue until stop reason, stop pre-compressing long transcripts (details were lost), and carry the user's formatting requirements into every segment. **需重启 server**。改：`src/minutes.js`

## 1.3.236 — 会议纪要识别失败可直接重试 / Retry minutes transcription

- 识别失败 / 取消且还没有逐字稿时，失败原因后直接给「重新识别」按钮 + 说明卡片（录音已保存、无需重传、可填发言人数），用原录音从第二步重来；有逐字稿时走原有「重新识别 / 重新整理」。**需重启 server**。改：`src/minutes.js` `public/minutes.html`

When transcription fails or is cancelled before any transcript exists, a retry button now appears right at the failure message — the recording is kept, no re-upload needed.

## 1.3.235 — 分身网页开启与管理 + 按角色引导 / Twin web admin & role onboarding

- **网页管理**：首页 设置 → 工具 → 🧬 分身，分页 概览 / 记忆 / 定时任务 / 推送通道 / 审批闸门 / 资产仓库——命令行能做的网页都能做。记忆增删改（自动维护 MEMORY.md 索引）；定时任务表单（每天/工作日/每周几/每月几号/间隔/只跑一次/自定义 cron 互转）；推送通道表单（企微 Secret 只选密钥库名，不收明文）；审批闸门（开关/范围/超时/提醒通道/规则/白名单/试一试）；资产仓库一键克隆/拉取（token 只拼进单条 git 命令、不落配置、输出抹掉）。新 `src/twin-admin.js`，接口 `/api/twin/*` 全部仅机主可用；面板拆到 `public/lib/twin.js`。
- **按角色引导**：开启改成「选角色（销售 / CTO / 总经理 等模板）→ 回答几个问题 → 勾选推荐任务」，一分钟完成；原有完整设置保留。
- **使用说明**：会话内置分身使用说明。
- 修复：runner / 推送脚本超时改整组杀进程（避免孤儿）；分身会话 notice 不再误触调度收尾。

Twin can now be enabled and managed entirely from the web UI, with role-based onboarding (sales / CTO / GM templates). **需重启 server**。改：`src/twin-admin.js`（新）`src/twin-templates.js`（新）`public/lib/twin.js`（新）`public/index.html` `CLAUDE.md`

## 1.3.234 — 分身层（myhi-twin）M1–M5 / Twin layer M1–M5

把 myhi 从远程终端工具升级为个人数字分身（RFC 0001）。**默认关闭**：没有 `~/.myhi/twin/` 时行为与原来完全一致。公司/业务连接器、推送脚本放私有仓库，不进本仓（开源边界）。

- **M1 跨项目全局记忆**（`src/twin.js`）：`myhi twin init` 建 `~/.myhi/twin/{twin.json,memory,ledger}`；每次拉起 claude 把全局 `MEMORY.md` 索引（≤1500 字）+ 写入路由规则拼进系统提示；只对机主会话生效（主口令 / 单用户唯一账号 / twin.json 点名）。
- **M2 常驻调度**（`src/twin-scheduler.js`）：server 每 15 秒读 `scheduled.json`（cron / 一次性 at），到点交给专属「🧬 分身·名字」会话执行；错过补最近一次、防重复、重启记中断；跟踪后台任务等 `task_notification` 回报才收尾；产出落 `runs/`；CLI `myhi twin list/add/remove/run/runs`。
- **M3 推送通道**（`src/twin-channels.js`）：`command`（本机脚本）/ `wecom-app`（企微自建应用，secret 只存密钥库名）/ 内置 `web`（会话亮「新完成」）；任务 `--push` 跑完推送、按上限截断、密钥脱敏。
- **M4 审批闸门**（`src/twin-gate.js`）：claude 启动注入 PreToolUse 钩子，命中删除 / git push / 发布 / 写库 / 停服务 / 对外发消息等规则就挂起，会话与首页弹「批准/驳回」卡片，超时（默认 10 分钟）与失联一律驳回；发给他人的推送也先审批。
- **M5 只读连接器**（`src/twin-connectors.js`）：连接器须声明 `readonly:true`；SQL 三道防线（声明 → 静态检查写语句/危险函数 → `BEGIN READ ONLY` 数据库层兜底）；参数白名单绑定；审计 `connector-audit.jsonl`；`myhi twin query` 取数、`myhi twin check` 扫不该入库的文件。

验证均为临时 HOME + 独立端口 + 真实 claude（记忆注入/补跑/防重复/企微 token 重取/审批拦删库/只读事务拒写等）。未做：M6 云端门面。**需重启 server**。改：`src/twin*.js`（新 7 个）`src/agent.js` `src/server.js` `bin/myhi.js` `public/*.html` `CLAUDE.md`

Twin layer: global cross-project memory, resident scheduler with push channels, approval gate for dangerous actions, read-only connectors. Off by default.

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
