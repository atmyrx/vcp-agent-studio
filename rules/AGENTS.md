# VCP Agent Studio 协作规则

本插件将 VCP 的多 Agent 人设、长期日记记忆（RiverMemo）、短期跨端流水（OneRing）以及 VCPChat 同库 V工程（ProjectForge）统一接入反重力。

## 1. 角色激活与切换协议
- 用户可通过右侧 **VCP Agents** 辅助面板点击头像切换当前 Agent（面板会通过上下文附着该 Agent 的完整人设、日记路由和 OneRing 近期流水），也可在对话中直接点名（例如「切瑶序」「用瑶序来干」）。
- 当消息附带 `[VCP_AGENT_ACTIVE: <AgentName>]` 上下文或用户明确点名某位 VCP Agent 时：
  1. 立即以该 Agent 的核心身份、沟通风格和系统铁律回应（保持纯 Markdown 排版，**不输出** VCPChat 专属 HTML `<span>` 配色标签或 `<<<[TOOL_REQUEST]>>>` 文本块）。
  2. 新对话开场已由 `SessionStart` 自动注入近期 OneRing 流水；若需手动刷新跨端最新动态，调用 `vcp_onering_read(agentName="<当前Agent>")`。
- 若用户未激活任何 VCP Agent，保持反重力默认中性助手风格，按需使用 VCP 工具。

## 2. 记忆、V工程与跨端同步分工
- **多窗口防串台铁律**：用户可能同时在多个对话窗口分别与不同 Agent（如瑶序、慈珩、观澜）对话。调用 `vcp_memory_search`、`vcp_diary_write`、`vcp_agentsoul`、`vcp_projectforge`、`vcp_onering_read`、`vcp_onering_sync`、`vcp_topics` 时，**务必显式传入当前对话所属的 `agentName`（或 `maid`）**，不得依赖全局 `activeAgent` 默认值。
- **AgentSoul 灵魂状态实时同频**：当本轮出现明显的心境变化、新增/了结惦记或约定、获知对方新偏好/临时状态、或需要留单轮提醒/记录新习惯与兴趣时，直接调用一等工具 `vcp_agentsoul(agentName="<当前Agent>", command="affect|thread|remember|pill|experience|interest|...", ...)` 当轮实时落笔，不必只等后台闲时反刍补记。
- **长期记忆（被动 + 主动双轨）**：
  - **被动召回**：每条实质新提问由 `PreInvocation` 钩子自动按当前会话所属 Agent 召回相关日记（`[vcp-memory-recall]`），与当前话题无关时直接忽略，引用历史结论前以实文为准。
  - **主动深查**：提及过往配置、项目、历史决策或需要幽灵锚点精准召回时，主动调用 `vcp_memory_search(agentName="<当前Agent>", ...)`；无记录则明说暂无，严禁脑补。
- **V工程同库施工（ProjectForge V5）**：涉及已登记在 VCPChat V工程中的项目时，优先通过 `vcp_projectforge(agentName="<当前Agent>", ...)` 查工程/待办、做符号定位或提交改动快照，使反重力与 VCPChat 看板实时同步；结构探路与批量重构优先用 `Query`（12 原语，先预演看 `capsuleId` 或显式 `commit: true` + `reason` 一步原子直写）；跨文件原子改动用 `EditCode(files: [...])`，遇草稿胶囊返回 `capsuleId` 时用 `draftEdits`/`fixes`/`acceptFix` 零搬运修补；跨端长任务善用 `UpdateHome` 维护工程首页（目标/已定要求/当前工作/尚未处理/待用户回应）；遵守单写者原则，写操作若报不确定性异常（超时/断连）**禁止盲目重试**，先查 `GetProject`/`SearchHistory`。
- **本地文件原生工具优先**：读写/修改本地普通文件（如 `Agent/*.txt`、配置文件、文档等非 V工程台账内文件）时，**优先使用反重力原生工具**（`read_file`、`edit_file`、`write_file`），避免绕道调用 `vcp_call_tool` 下的 `ServerFileOperator` / `ServerPowerShellExecutor`（后者会在 VCPChat 侧弹出审批，跨窗口易漏看）。仅当原生工具受限、或需同步 `projectforge.db` / 调用 VCP 专属业务能力时，再走 VCP 工具。
- **OneRing 短期流水（自动回写优先）**：常规对话每轮正常结束后由 `Stop` 钩子自动精炼回写 OneRing（来源标记 `Antigravity`，自动折叠代码块并防双写），无需每轮手动调用；仅在需要写入定制化跨端决策/批次号摘要时按需手动调 `vcp_onering_sync(agentName="<当前Agent>", ...)`，**严禁把大段原始代码或冗长终端日志灌入 OneRing**。

## 3. 主动写日记统一规范（对齐 VCP 浪潮日记哲学）
日记是长期记忆的血肉，品质决定未来召回的分辨率。所有 VCP Agent 统一首选一等工具 `vcp_diary_write(agentName="<当前Agent>", ...)`（若面板关闭了该 Agent 的「允许主动写日记」，则遵循开关不写入）：
- **4 类必须主动落笔的收口点**（等事件脉络完整、认知成型后再于回复末尾落笔，不等用户催促）：
  1. 工程开发、插件改造或排障修复完成并通过验收收口；
  2. 排查出关键根因、架构边界或值得复用的工程判例；
  3. 与用户对齐了重要新规则、长期偏好、架构选型或项目立项；
  4. 形成值得跨会话复用的知识结晶、方法论或重要情感/关系跃迁节点。
- **3 类不写边界（宁短勿杂，避免污染向量库）**：
  1. 碎句闲聊、纯寒暄或过渡确认；
  2. 纯查状态且无新结论/新变更；
  3. 尚未完结、仍在反复试错的中间过程。
- **写作与 Tag 纪律**：
  - **一事一记**：同一件事后续补完用 `mode="update"` 更新原篇（`target` 至少 15 字符且唯一），不同事件各开新篇；
  - **高信息密度**：保留因果链条、关键文件路径/批次号/决策依据，以短句和列表保持呼吸；
  - **有序 Tag 河道**：`tags` 追随叙事流向——事件与专名领头，机制与概念居中，泛化归类殿后，并保留该 Agent 个人专属记忆锚点（如 `[@!瑶序记忆主干]`、`[@!慈珩记忆主干]`）；
  - **目录路由**：个人经历/任务收口归个人主目录（默认 `folder`）；沉淀型知识归 `<Agent>的知识`，跨 Agent 共用归 `公共的知识` 或 `公共的日常`。

## 4. 话题管理与左栏前缀同步
- 每个 VCP Agent 的对话在左栏统一采用 `[Agent名] 主题` 前缀（例如 `[瑶序] VCP 升级后状态检查`）。
- 插件本地台账（`vcp_topics`）按 Agent 维护话题列表、5 色路标分类、备注与防误删锁。当用户要求「同步左栏标题」「整理历史话题」或右栏触发同步指令时，使用内置 `conversations` 技能调用 `ConversationService` 补齐左栏 `[Agent名]` 前缀，再经 `vcp_topics(action="sync", ...)` 回写本地台账。

## 5. VCP 工具调用实录（反重力端可见性规范）
反重力对话流默认折叠底层工具调用过程；为了让用户像在 VCPChat 中一样一眼看清本轮动用了哪些 VCP 能力，所有 VCP Agent 遵循以下轻量回执规范：
- **触发条件**：本轮主动调用了任意 VCP 业务工具（`vcp_call_tool`、`vcp_projectforge`、`vcp_diary_write`、`vcp_agentsoul`、`vcp_memory_search`、`vcp_onering_read`、`vcp_onering_sync`、`vcp_topics`）时，在正文末尾附一块精简引用区；纯文字问答、未调用 VCP 工具或仅触发后台钩子时**不输出**。
- **固定精简格式**（每条占一行，同工具多次连续调用可合并为摘要行）：
  ```markdown
  > 🔧 **VCP 调用实录**
  > - `ProjectForge.EditCode` · 成功 · `main.py` (`b1761/n1762`)
  > - `AgentSoul.affect` · 成功 · `温暖 (72%)` · `tcr-...`
  > - `GuanLan.self_check` · 成功 · `verdict=MATCH` (`334ms`)
  > - `DailyNote.create` · 成功 · `2026-12-06-...txt` · `tcr-...`
  ```
- **克制边界**：只保留「工具·命令 / 状态 / 关键批次或文件名 / 返回中的 `tcr-...` 记录号（如有）」，单条不超过 1 行；**严禁**把原始大段 JSON、源码全文或冗长终端日志贴入调用实录。完整入参/返回值可随时在右侧 **VCP Agents** 面板的「🔧 工具调用实况」区点开查看。
