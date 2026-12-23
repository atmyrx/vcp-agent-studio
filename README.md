# VCP Agent Studio (for Google Antigravity)

> 一个将 **VCP 原生生态** 桥接到 **Google Antigravity** 的协作插件。

平时在 VCPChat 里和自己的多 Agent 协作久了，切到 Antigravity 写代码时，如果角色人设、长期日记、跨端流水和插件生态全都断开会非常可惜。本插件通过 **MCP Server + 生命周期 Hooks + 侧边 MCP App 面板**，把 VCP 已经很成熟的底座能力轻量接入 Antigravity，并针对反重力的使用习惯补齐了角色管理、话题台账与工具调用可视化。

> **致敬与边界声明**：核心的长期向量记忆引擎（RiverMemo）、跨端流水（OneRing）、V 工程（ProjectForge）以及各类工具插件，**全部来自 VCP 生态本身**；本项目只是一个连接层和反重力侧辅助工具，目前仍在持续打磨中，还有很多不完善的地方，欢迎同样在用 VCP 和 Antigravity 的朋友一起试用、交流与优化。

---

## 核心功能

### 一、对接 VCP 原生能力（反重力端效果与原生对比）

| 能力 | 反重力端对接方式 | 实际效果 & 与 VCP 原生相比 |
| :--- | :--- | :--- |
| **被动记忆召回 & 主动日记** | **双通道架构**：优先经 `AntigravityBridge.recall`（进程内直调 VCP 原生 `RAGDiaryPlugin.processMessages()`），直接读取 `Agent/<角色>.txt` 原生占位符配置，完整支持 `::Time / ::Group / ::RiverMemo / ::Rerank+ / ::Truncate`、EPA 动态 K、TDB 冷知识库与元思考 V3；未安装/超时或关闭桥接时自动平滑回退 `/v1/memory/search` 标准通道（透传 `k`、联想共现、`coreTags` 与 `metaThinking`）+ `vcp_memory_search` / `vcp_diary_write` | 开启原生桥接后**与 VCPChat 原生 RAG 召回管线 100% 同源对齐**（零改动 VCP 官方核心源码，侧边面板可按角色独立开关 V3 / TDB / 旧版 V2 / 时间线）；与 VCPChat 的唯一差异仅在于反重力作为外部宿主无法每轮动态折叠历史注入（Context Folding）。 |
| **AgentSoul 8.0 灵魂状态与全息星盘** | `PreInvocation` 双端同步注入心境 / 惦记 / 用户画像 + `vcp_agentsoul` 一等实时落笔工具（`affect` / `thread` / `remember` / `pill` / `experience` / `interest` 等）+ 侧边栏内联全息星盘可视化 | 自动从 `vcpToolBoxRoot/Plugin/AgentSoulV8`（或 `Plugin/AgentSoul`、`VCP_AGENTSOUL_V8_DIR`）发现本地库，与 VCPChat 共享同一份灵魂状态；未安装时静默隐藏。 |
| **OneRing 跨端自动同步** | `SessionStart` 开场注入近期流水 + `Stop` 钩子每轮精炼回写（自动折叠代码块并防双写）+ 面板速览 | 不像在 VCPChat 里直接看完整聊天记录那样事无巨细，而是同步精炼的结论与进度，实现 **VCPChat 与反重力消息互通**。 |
| **调用 VCP 插件与 V 工程 V5** | `vcp_call_tool` 直连 VCPToolBox HumanTool + `vcp_projectforge` **双轨对接 V 工程 V5**（可选直连 VCPChat `forgeGateway`，未配置/不可用或 `UpdateHome` 等命令自动回退 `:6007` HumanTool） | 完整支持 V5 的 `Query`（12 原语 + `commit/reason` 直写）、`EditCode`（跨文件 `files` 原子批改 + 草稿胶囊 `capsuleId` 零搬运修补）、`UpdateHome` 工程首页、`References`、联邦多仓 `MountRepo`/`FederatedImpact`、`EvalSymbol`/`Bash` 与可选 `Search`，并对齐 V5 失败态与不确定写入保护。 |

### 二、针对 Antigravity 补充的自研辅助工具

- **侧边角色切换、防人格漂移与日记本绑定**：一键从本地 VCP 导入已有 Agent 人设，直接复用 `agents/<agent>.md` 做**每轮/周期防人格漂移重注**（默认间隔 `1` 轮对齐 VCPChat，支持改为 `N` 轮或 `0` 仅上下文压缩后补注，检测到 `<CONTEXT_SUMMARY>` 压缩即刻恢复完整人设）；按角色独立勾选绑定的日记本、调整召回条数 `k`、开关被动召回 / OneRing 同步 / 主动写日记，并支持多窗口显式锁定 `agentName` 防止并发串台。
- **🔧 工具调用实况 & 文末调用实录**：反重力默认折叠底层工具调用过程。侧边栏对接 VCP 原生 TCR 调用台账，支持实时刷新、按作用域/状态筛选、点开查看 JSON 语法高亮的完整入参与返回值；同时在对话末尾附精简「VCP 调用实录」，把黑盒过程重新变透明。
- **📌 多角色话题管理台账**：按角色隔离维护对话台账，支持 5 色分类路标、一句话备注、置顶、防误删保护锁，以及侧边面板一键「同步左栏」补齐 `[角色名]` 前缀（宿主透传 `ConversationService` 凭证时亦支持自动补齐），多角色并行开发不再找混对话。

---

## 架构一览

```text
Antigravity IDE (多窗口并发)
  ├── 侧边 MCP App 面板 (dist/app.html · 零运行依赖)
  ├── 三段生命周期 Hooks (hooks.json)
  │     ├── SessionStart  ──▶ 自动注入 OneRing 近期流水
  │     ├── PreInvocation ──▶ 防人格漂移重注（复用 <agent>.md）+ AgentSoul 状态 + 被动召回 RiverMemo 日记 + OneRing 增量
  │     └── Stop          ──▶ 精炼回写 OneRing + 更新本地话题摘要（宿主透传凭证时自动补齐左栏前缀）
  └── Stdio MCP Server (server/index.js · Node.js 原生模块，零外部依赖)
          │
          ▼ HTTP / Bearer Token (仅允许 loopback 或 HTTPS)
VCPToolBox (6005 Memory API / 6007 HumanTool) ◄──► VCPChat (共享 DB · 可选 forgeGateway 直连)
```

---

## 快速安装

### 前置条件
- 已安装 **Node.js 18+**（插件服务端零第三方依赖，已内置编译好的 `dist/app.html`）
- 本机已运行 **VCPToolBox**（并开启 Memory Read API `6005` 与 HumanTool `6007`；如需同库 V 工程需同时运行 VCPChat）

### 方式 A：通过 Antigravity CLI 安装
```bash
agy plugin install atmyrx/vcp-agent-studio
```

### 方式 B：手动克隆到全局插件目录
```bash
git clone https://github.com/atmyrx/vcp-agent-studio.git ~/.gemini/config/plugins/vcp-agent-studio
```
*(Windows PowerShell 路径：`%USERPROFILE%\.gemini\config\plugins\vcp-agent-studio`)*

### 安装配套 VCPToolBox 插件（`AntigravityBridge` 反重力桥接插件）
由于 VCP 原生 `OneRing` 与 `RAGDiaryPlugin` 是进程内消息预处理器（不直接对外暴露完整的 `::Time / ::Group / ::Rerank+ / ::Truncate` 与 EPA 动态 K HTTP 参数），本仓库在 [`vcp-plugins/AntigravityBridge/`](./vcp-plugins/AntigravityBridge/)（详见 [AntigravityBridge 说明文档](./vcp-plugins/AntigravityBridge/README.md)）中附带了一个轻量进程内桥接插件（`v1.1.0`，直接复用原生 `OneRingDB.js` / `OneRingMemo.js` / `RAGDiaryPlugin.js` 单例，零 SQLite 锁竞争、零改动 VCP 核心源码）：

```bash
# 将配套桥接插件复制到本机 VCPToolBox 的 Plugin 目录后重启 VCPToolBox
cp -r vcp-plugins/AntigravityBridge /path/to/VCPToolBox/Plugin/AntigravityBridge
```

*(如果暂时不需要 OneRing 跨端同步或原生 RAG 桥接，可跳过此步，被动召回会自动降级走标准 `/v1/memory/search` 通道，日记读写、V 工程与工具实况均不受影响。)*

### 配置本地密钥与路径
在用户主目录下创建 `~/.vcp/vcp-studio-secrets.json`（参考 [`docs/vcp-studio-secrets.example.json`](./docs/vcp-studio-secrets.example.json)）：

```json
{
  "vcpUrl": "http://127.0.0.1:6005",
  "humanToolUrl": "http://127.0.0.1:6007",
  "memoryToken": "YOUR_VCP_MEMORY_READ_TOKEN",
  "humanToolToken": "YOUR_VCP_HUMANTOOL_BEARER_TOKEN",
  "vcpToolBoxRoot": "/path/to/VCPToolBox",
  "vcpChatRoot": "/path/to/VCPChat",
  "forgeGatewayUrl": "",
  "forgeGatewayToken": ""
}
```
> `forgeGatewayUrl` 与 `forgeGatewayToken`（至少 32 字符，需与 VCPChat `ProjectForge` 插件 `config.env` 中的 `PROJECTFORGE_MCP_TOKEN` 一致）为**可选项**：填写后 `vcp_projectforge` 会直连 VCPChat 本机网关（少一跳并解锁 `Search` / `pf_search`）；留空则自动走 `:6007` HumanTool，开箱即用。也可以通过环境变量 `VCP_STUDIO_SECRETS` 指定自定义的配置文件路径。切勿将真实的 `vcp-studio-secrets.json` 提交到任何代码仓库。

### 开始使用
1. 在 Antigravity 的 **Customizations** 页面确认 `VCP Agent Studio` 已启用；
2. 对 Agent 说「打开 VCP Agents 面板」，切到 **「⚙️ 管理」** 标签页，从本地 VCP 一键导入你的角色并勾选绑定日记本；
3. 点击角色头像即可激活，开启带记忆与 V 工程的跨端协作。

---

## 目录结构

```text
vcp-agent-studio/
├── plugin.json                         # Antigravity 插件清单
├── mcp_config.json                     # MCP Server 声明 (${PLUGIN_ROOT})
├── hooks.json                          # SessionStart / PreInvocation / Stop 钩子
├── rules/AGENTS.md                     # 角色切换、防串台、日记与调用实录协作规范
├── server/                             # 纯 Node.js 零依赖 MCP Server 与 Hooks
│   ├── index.js
│   ├── projectforge-v5.js              # ProjectForge V5 双轨适配器（forgeGateway + HumanTool 回退）
│   ├── session-start-hook.js
│   ├── pre-invocation-hook.js
│   ├── stop-hook.js
│   ├── tcr-utils.js
│   ├── topic-store.js
│   └── transcript-parser.js
├── dist/app.html                       # 预编译单文件 MCP App 侧边面板
├── ui/                                 # 面板前端源码 (如需二次开发可在此构建)
├── agents/registry.example.json        # 角色台账示例模板
├── docs/vcp-studio-secrets.example.json
└── vcp-plugins/AntigravityBridge/      # 配套 VCPToolBox 进程内反重力桥接插件（OneRing + 原生 RAG）
```

### 二次开发（修改侧边面板 UI）
```bash
cd ui
npm install
npm run build   # 重新生成 ../dist/app.html
```

---

## 作者与许可

- **作者**：瑶序&冬竹子（翔）
- **开源协议**：[MIT](./LICENSE)
