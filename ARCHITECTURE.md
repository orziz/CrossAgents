# CrossAgents 架构设计

核心原则：**极简轻量、严格单向解耦、零电脑控制、真实工作区协作**。

## 一、职责边界

CrossAgents 是独立的本地跨宿主多 Agent 协作底座（零外部 npm 依赖、Node 22.13+ `node:sqlite` WAL），只聚焦五件事：

1. **会话注册与在线发现**：跨宿主无感自动加入、心跳状态与元数据绑定（如 `threadId` / `conversationId`）。
2. **消息总线**：点对点、广播、`fyi/normal/urgent` 优先级、已读与回复回执（`send` / `ask` / `reply` / `receipts`）。
3. **DAG 任务板与并发写隔离**：`depends` 依赖门禁、原子租约（`claim` / `renew` / `submit` / `verify`）、共享工作树路径写锁与 Git `worktree` 分支隔离（含已验收状态与 commit SHA 合并门禁）。
4. **精确能力路由**：4 元路由 `{ host, channel, model, capability }`（用于挂载生图、专用模型、CLI 工具或编辑器插件）。
5. **非阻塞宿主原生唤醒**：按各宿主原生机制适配，绝不在同步 `Stop` Hook 中长睡眠卡界面，也绝不使用模拟键鼠。

任何上层编排器（如 `odai`、自定义脚本或人工主会话）都只需单向通过 CLI / MCP / `Hub` API 驱动 CrossAgents；CrossAgents 本身不依赖任何特定编排器。

## 二、目录结构

```text
CrossAgents/
├── ARCHITECTURE.md
├── LICENSE
├── README.md
├── package.json             # 零外部依赖，bin: ca, cas, crossagents, ca-mcp
├── bin/
│   ├── ca.mjs               # 统一 CLI
│   └── ca-mcp.mjs           # 标准 stdio MCP Server
├── src/
│   ├── hub.mjs              # SQLite WAL 核心与向上自动发现
│   ├── route.mjs            # 4 元精确路由校验
│   ├── standby.mjs          # wake/wait 与 Claude Desktop 门铃
│   ├── native.mjs           # 非阻塞事件拉取、peek/ack 与防重复通知
│   ├── worktree.mjs         # Git worktree 创建/检查/带门禁合入/清理
│   ├── git-exclude.mjs      # 初始化项目和创建工作树时安全更新 Git 本地排除项
│   ├── hook.mjs             # 跨宿主统一生命周期 Hook
│   ├── claude-collaboration.mjs # Claude 桌面个人规则及可选的新项目自动加入
│   ├── agy-sidecar.mjs      # 反重力 App 原生收件提醒与可选 Sidecar
│   ├── dsh-plugin.mjs       # DSH 会话绑定、空闲监听和异步投递确认
│   ├── setup.mjs            # 全局/项目级 Hook 无损合并安装与卸载
│   ├── codex-wake.mjs       # Codex App 非阻塞唤醒桥（rollout 判忙 + codex queue）
│   ├── provider.mjs         # 专用 CLI / stdio JSON-lines 能力提供者
│   └── plugin-client.mjs    # 编辑器插件桥接客户端（含 VS Code LM API）
└── test/
    ├── hub.test.mjs
    ├── hooks.test.mjs
    ├── agy-sidecar.test.mjs
    ├── claude-collaboration.test.mjs
    ├── dsh-plugin.test.mjs
    ├── worktree.test.mjs
    ├── mcp.test.mjs
    └── provider.test.mjs
```

## 三、全宿主无感接入矩阵

| 宿主 | 自动注册 | 活跃/续租 | 待命与唤醒 |
|---|---|---|---|
| **Claude Code (Desktop / CLI)** | `SessionStart`，桌面端可选自动初始化 | `UserPromptSubmit` / `PostToolUse` | 原生 `Stop (asyncRewake: true)` + `FileChanged (.crossagents-wake)` |
| **Antigravity** | `SessionStart` 绑定 `conversationId` | 每次 `PreInvocation` 查收新通知，首轮另查任务 | 正常 `Stop` 至多继续一次。App 内可用 `agentapi`，外部发件可选 App 托管的 Sidecar |
| **Codex (App / CLI)** | `SessionStart`（绑定 `threadId`） | `UserPromptSubmit` | `Stop` 零阻塞；按需通过 `ca wake-bridge codex` 调用 `codex queue` |
| **DSH** | Cordis 插件 | 状态事件和心跳 | 空闲时调用 `followup`，成功后确认 |
| **Gemini CLI / OpenCode / VS Code** | `ca-mcp` / `ca provider` / `crossagents/plugin` | 由所在宿主发起 | MCP 提供收件和等待工具，实际唤醒取决于宿主 |

启用 `claude-collab` 后，Claude Code 桌面端在启动、收件及唤醒时核对用户级个人规则。只有原生桌面版的全局 `SessionStart` 能自动初始化新项目。收件提醒与发信分别由 Hook 和会话处理。Hook 不替模型发信，消息、任务和项目配置都不能代替个人授权。

## 四、收件与通知

1. `send`、`ask` 和 `reply` 在同一个 SQLite 事务内写入消息、收件人和回执。除 `fyi` 外，同时排队通知。发件只要求对方已注册且未离开。持有任务租约时仍能收到消息。
2. 宿主在事务提交后尝试通知。`wakes.state` 只描述通知。相同发件人的多条消息可共用一次通知，每条消息各有回执。手动 `wake` 与消息通知独立。
3. 只有收件会话执行非预览的 `inbox` 才会标记取件。Hook 只注入收件提示，正文始终作为外部数据处理。CLI 和 MCP 按本项目的原生会话标识复用绑定，禁止把最近活跃窗口当作默认收件人。
4. 可选的反重力 Sidecar 只对已登记的桌面会话生效。它与客户端内的原生发送共用一次空闲期的投递资格，失败时恢复资格并保留通知。任务邀请和普通邮件分开处理，Sidecar 只提醒收件。
