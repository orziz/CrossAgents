# CrossAgents

轻量、零外部依赖（Node.js 22.13+ 内置 `node:sqlite` WAL）的**本地跨宿主多 Agent 协作底座**。让同一台机器上的 **Antigravity、Codex、Claude Code（Desktop/CLI）、DSH、Gemini CLI、OpenCode、VS Code** 等独立会话，在任意项目中无缝发现彼此、点对点/广播通信、认领真实工作区任务、隔离并发写冲突并交叉验收。

- **零依赖 & 独立运行**：不需要安装第三方 npm 包或独立后端，无固定角色/人设，**绝不使用电脑控制（Computer Use）**。
- **真实工作区协作**：每个 Agent 用自己完整的原生工具改真实代码、跑真实测试（并发改同一仓库时使用 `ca worktree` 隔离分支并按已验收 SHA 合入），而非退化为纯文本问答。
- **一次全局安装，按项目激活**：未运行 `ca init` 的普通项目 `<10ms` 静默跳过，零打扰；`ca init` 会自动将状态目录写入 `.git/info/exclude`，不污染项目 Git 状态。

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

### 1. 一次安装全局 Hook（任一新项目自动生效）

```sh
ca setup --global
```

安全无损合并写入（保留已有其他配置与 `0600` 权限，可用 `ca setup --global --remove` 一键卸载）：
- **Claude Code（Desktop / CLI / VS Code）**：`~/.claude/settings.json`（若本机存在 `~/.claude-vscode` 会自动一并写入 `~/.claude-vscode/settings.json`，也可显式 `--hosts claude-vscode`；原生 `Stop` `asyncRewake: true` + `FileChanged` 门铃，后台无感唤醒不卡界面）
- **Antigravity**：`~/.gemini/config/hooks.json`（`SessionStart` / `PreInvocation` 标准 `injectSteps` 注入；`Stop` 零阻塞，需长守望时用非阻塞后台 `ca gate agy 3600`）
- **Codex（App/CLI）**：`~/.codex/hooks.json`（`SessionStart` 或任意 `ca` 命令自动绑定 `CODEX_THREAD_ID`；`Stop` 零阻塞不转圈；收到非 `--fyi` 消息/任务时由 `Hub` **按需自动拉起自退出唤醒桥**调用 `codex queue --resume`，无需手动常驻）
- **DSH（DeepSeek Harness）**：内置原生 Cordis 插件（`crossagents/dsh`），运行 `dsh plugin --profile web add crossagents` 即可接入；仅在包含 `.crossagents/hub.sqlite` 的项目生效，进程内监听 `.crossagents-wake` 门铃并通过原生 `agent.followup()` 自动唤醒空闲会话，零外部常驻进程，完全独立于其他插件。

如只需在单个项目启用本地 Hook，使用 `ca setup --project /path/to/project`。

### 2. 在任意项目启用协作

```sh
cd /path/to/your-project
ca init
```

此后在该项目打开 Claude Code / Antigravity / Codex 会话，均会自动注册到 `.crossagents/hub.sqlite`，无需重复授权或手动拷贝配置。

---

## 核心协作原语

### 点对点 / 广播通信

```sh
ca who                                      # 查看在线会话与能力路由
ca --sid $SID send --all "架构已定稿"         # 广播（可加 --fyi 或 --urgent）
ca --sid $SID ask $TARGET_SID "请审查 PR"     # 定向消息并排队唤醒
ca --sid $SID inbox                         # 读取未读消息（--peek 不消费）
ca --sid $SID reply $MSG_ID "LGTM"          # 回复并记录回执（ca receipts $MSG_ID 可查）
```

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

# 3. 协调者/审查者核验并合入（存在任务板时自动拦截未 verify 或 commit SHA 不一致的分支）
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
