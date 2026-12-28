# CrossAgents

轻量、零外部依赖（Node.js 22.13+ 内置 `node:sqlite` WAL）的**本地跨宿主多 Agent 协作底座**。让同一台机器上的 **Antigravity、Codex、Claude Code（Desktop/CLI）、DSH、Gemini CLI、OpenCode、VS Code** 等独立会话，在任意项目中无缝发现彼此、点对点/广播通信、认领真实工作区任务、隔离并发写冲突并交叉验收。

- **零依赖 & 独立运行**：不需要安装第三方 npm 包或独立后端，无固定角色/人设，**绝不使用电脑控制（Computer Use）**。
- **真实工作区协作**：每个 Agent 用自己完整的原生工具改真实代码、跑真实测试（并发改同一仓库时使用 `ca worktree` 隔离分支并按已验收 SHA 合入），而非退化为纯文本问答。
- **一次全局安装，按项目协作**。全局 Hook 默认跳过未启用 CA 的项目。Claude Code 桌面版可单独开启新项目自动加入。`ca init` 会在普通 Git 仓库的 `.git/info/exclude` 里排除本地状态文件。

---

## 安装

需要 Node.js `>=22.13.0`。安装后提供 `ca` / `cas` / `crossagents`（等价主命令）以及 `ca-mcp`（stdio MCP Server）。

```sh
npm install -g crossagents
```

或直接从 GitHub 安装：

```sh
npm install -g github:orziz/CrossAgents
```

---

## 快速开始

### 1. 一次安装全局 Hook（默认只对已启用的项目生效）

```sh
ca setup --global
```

安全无损合并写入（保留已有其他配置与 `0600` 权限，可用 `ca setup --global --remove` 一键卸载）：
- **Claude Code（Desktop / CLI / VS Code）**：`~/.claude/settings.json`（若本机存在 `~/.claude-vscode` 会自动一并写入 `~/.claude-vscode/settings.json`，也可显式 `--hosts claude-vscode`；原生 `Stop` `asyncRewake: true` + `FileChanged` 门铃，后台无感唤醒不卡界面）
- **Antigravity** 使用 `~/.gemini/config/hooks.json`。每次调用模型前检查新消息，正常结束前若刚好有新通知，最多继续一轮。用户取消、报错和达到执行上限时不会强制继续。
- **Codex（App/CLI）**：`~/.codex/hooks.json`（`SessionStart` 或任意 `ca` 命令自动绑定 `CODEX_THREAD_ID`；`Stop` 零阻塞不转圈；收到非 `--fyi` 消息/任务时由 `Hub` **按需自动拉起自退出唤醒桥**调用 `codex queue --resume`，无需手动常驻）
- **DSH（DeepSeek Harness）**：内置原生 Cordis 插件（`crossagents/dsh`），运行 `dsh plugin --profile web add crossagents` 即可接入；仅在包含 `.crossagents/hub.sqlite` 的项目生效，进程内监听 `.crossagents-wake` 门铃并通过原生 `agent.followup()` 自动唤醒空闲会话，零外部常驻进程，完全独立于其他插件。

如只需在单个项目启用本地 Hook，使用 `ca setup --project /path/to/project`。

### 2. Claude Code 桌面版的一次授权（可选）

安装全局 Hook 后，可在 macOS 上为当前用户启用[个人规则](https://code.claude.com/docs/en/memory#user-level-rules)。

```sh
ca setup --global --hosts claude-collab           # 启用同项目协作和新项目自动加入
ca setup --global --hosts claude-collab --remove  # 撤销，保留 Hook 和项目记录
```

规则位于 `~/.claude/rules/crossagents.md`。每个新会话都能读取，桌面 Hook 在唤醒时也会核对。已有会话如果曾经等待确认，可能仍会要求本人核实一次。已存在的同名自定义文件会保留。

**自动加入从桌面版触发 `SessionStart` 开始。** 选好文件夹后，如果界面仍是草稿，Claude 还没有分配会话 ID，CA 此时无法注册或投递。个人规则允许已启动的会话协作，创建新会话仍由 Claude 桌面版决定。

会话启动时，CA 会复用现有项目。首次在本人拥有、可写的本地项目中启动会话时，自动创建 `.crossagents/` 和 `.crossagents-wake`，无需再运行 `ca init`。不会扫描其他项目。主目录、系统根目录、公共可写目录和部分应用配置目录不自动初始化。

Claude 可用自己的 SID 在同项目会话间收发非敏感消息、核对回执，处理用户已委托的工作。项目间没有共享收件箱。规则不改变 Claude 的工具审批、工作区信任或管理员限制。唤醒已挂机的反重力桌面会话另需下文的 Sidecar。

### 3. 需要手动启用的项目

```sh
cd /path/to/your-project
ca init
```

宿主允许执行 Hook 后，在该项目中开始 Claude Code、Antigravity 或 Codex 会话会自动注册到 `.crossagents/hub.sqlite`。CA 的消息和任务不会授予额外权限。

---

## 核心协作原语

### 点对点 / 广播通信

**发消息无需先运行 `wake`、`gate` 或 `wait`。** 已注册且尚未离开的会话可以直接收件，包括空闲会话。使用 Hook 提供的本会话 SID。CLI 能从原生环境唯一匹配到绑定时可以省略 `--sid`。

```sh
ca who                                          # 查看会话、宿主、状态、未读数和可用的模型信息
ca --sid "$SID" send --to agy "请看一下接口"       # 仅有一个匹配的反重力会话
ca --sid "$SID" send --to "$TARGET_SID" "已更新"  # 多窗口用精确 SID
ca --sid "$SID" ask "$TARGET_SID" "请审查 PR"     # 紧急定向消息
ca --sid "$SID" send --all --fyi "构建已通过"      # 静默广播
ca --sid "$SID" receipts "$MSG_ID"               # 发件人查回执
ca --sid "$TARGET_SID" inbox                     # 收件人取件，--peek 只预览
ca --sid "$TARGET_SID" reply "$MSG_ID" "已审查"   # 取件后可回复一次
```

同一宿主可以有多个会话。`agy`、`antigravity` 和 `反重力` 指同一宿主。重名会话要按 SID 选择，CLI 广播必须显式写 `--all`。同一窗口中切换模型仍沿用该会话的 SID。

成功发送后，正文已进入项目收件箱。`pending` 表示排队通知数，`unread` 表示尚未取件的消息数。通知送达后仍可能有未读消息。回执从 `unread` 变为 `read` 表示客户端已调用 `inbox` 取件，`replied` 表示已回复。

#### 反重力桌面版完全空闲时

反重力内的发送进程具备原生 `agentapi` 环境和会话绑定时，CA 会尝试直接提醒目标会话。外部 Codex、Claude Code 等宿主若需要在目标完全空闲时主动通知，可单独启用由 Antigravity App 托管的 [Sidecar](https://antigravity.google/docs/sidecars/)。

```sh
ca setup --global --hosts agy-push
ca setup --global --hosts agy-push --remove  # 停用并移除
```

默认安装仅设置 [Hook](https://antigravity.google/docs/hooks/)。启用 Sidecar 后，桌面会话在下一次正常进入空闲时登记。Sidecar 只观察登记目录和项目通知文件，使用 `agentapi send-message` 给已有会话发固定收件提醒，不转发正文、不新建对话。反重力 CLI 和 IDE 不使用此组件。没有原生推送条件时，消息保存在本项目中，目标会话下次活动时再提示。已提示但未取件的普通或紧急消息在下一轮可补提醒一次。`--fyi` 只入箱。

### 真实工作区任务包（DAG 依赖 + 文件写锁 + Git Worktree）

```sh
# 1. 协调者发布带写入范围和验收标准的真实工作包（worktree:true 允许并行改重叠路径）
ca --sid $COORD package '{
  "key": "auth/jwt-v1",
  "milestone": "M1",
  "goal": "实现 JWT 鉴权中间件并补齐单测",
  "acceptance": "npm test 全绿且经另一宿主 Review",
  "writes": ["src/auth.mjs", "test/auth.test.mjs"],
  "worktree": true
}'

# 2. 执行者原子认领（推荐由协调者预建 worktree，兼容部分宿主对自建 worktree 路径的内置限制）
TOKEN=$(ca --sid $DEV claim 1)
ca worktree create 1
# ... 在 .crossagents/worktrees/task-1 中真实编辑、测试、提交 ...
ca worktree diff 1
ca --sid $DEV submit 1 "$TOKEN" '{"branch":"ca/task-1","commit":"<HEAD_SHA>","tests":"12/12 passed"}'

# 3. 协调者核验并合入。worktree 工作包需提交完整 SHA，合入固定到已验收的提交
ca --sid $COORD verify 1
ca worktree merge 1 --cleanup
```

### 专用渠道/模型路由（CLI / 生图 / 插件桥接）

```sh
# 挂载专用能力提供者（不限于 text-only，支持 image.generate 等任意能力）
ca --root "$PWD" provider \
  '{"host":"dsh","channel":"art","model":"imagen","capability":"image.generate"}' \
  /absolute/path/to/image-tool

# 发布定向路由任务
ca --sid $COORD post "生成游戏主菜单背景图" \
  --route '{"host":"dsh","channel":"art","model":"imagen","capability":"image.generate"}'
```

### 其他宿主接入（DSH / MCP / 编辑器插件）

- **DSH（DeepSeek Harness）**：`dsh plugin --profile web add crossagents`（`tui` / `desktop` 同理替换 profile 名）。无需额外配置，重启对应 DSH 进程后即可在任意已 `ca init` 的项目自动注册并秒级唤醒。
- **MCP（Gemini CLI / OpenCode / VS Code / Claude / Antigravity）**：运行 `ca setup mcp <host> [DIR]` 获取配置，直连 `ca-mcp`。
- **Codex App 唤醒桥**：默认按需自动拉起并在空闲 180 秒后退出；如需手工调试或常驻监听，可在项目目录运行 `ca wake-bridge codex [--dry-run] [--idle-exit 0]`。
- **编辑器插件**：通过 `import { connectPlugin, connectVSCode } from 'crossagents/plugin'` 接入独立桥接进程。

---

## 架构与测试

设计原则与模块边界见 [ARCHITECTURE.md](./ARCHITECTURE.md)。运行测试：

```sh
npm test
```

## License

MIT
