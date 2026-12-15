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
│   ├── hook.mjs             # 跨宿主统一生命周期 Hook（未启用项目 <10ms 跳过）
│   ├── setup.mjs            # 全局/项目级 Hook 无损合并安装与卸载
│   ├── codex-wake.mjs       # Codex App 非阻塞唤醒桥（rollout 判忙 + codex queue）
│   ├── provider.mjs         # 专用 CLI / stdio JSON-lines 能力提供者
│   └── plugin-client.mjs    # 编辑器插件桥接客户端（含 VS Code LM API）
└── test/
    ├── hub.test.mjs
    ├── hooks.test.mjs
    ├── worktree.test.mjs
    ├── mcp.test.mjs
    └── provider.test.mjs
```

## 三、全宿主无感接入矩阵

| 宿主 | 自动注册 | 活跃/续租 | 待命与唤醒 |
|---|---|---|---|
| **Claude Code (Desktop / CLI)** | `SessionStart` | `UserPromptSubmit` / `PostToolUse` | 原生 `Stop (asyncRewake: true)` + `FileChanged (.crossagents-wake)` |
| **Antigravity** | `SessionStart` (`injectSteps`) | `PreInvocation` (`invocationNum === 0`) | `Stop` 零阻塞；需要常驻守望时后台运行 `ca gate agy 3600` |
| **Codex (App / CLI)** | `SessionStart`（绑定 `threadId`） | `UserPromptSubmit` | `Stop` 零阻塞；按需通过 `ca wake-bridge codex` 调用 `codex queue` |
| **Gemini CLI / OpenCode / VS Code / DSH** | `ca-mcp` / `ca provider` / `crossagents/plugin` | 内置心跳 | 原生 MCP / stdio 桥接监听 |
