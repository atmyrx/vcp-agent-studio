# AntigravityBridge（反重力桥接插件）

> **作者**：瑶序&冬竹子（翔）  
> **配套主插件**：[VCP Agent Studio (for Google Antigravity)](../../README.md)  
> **插件类型**：VCPToolBox 进程内直连混合插件（`hybridservice` · `protocol: "direct"`）

---

## 为什么需要这个插件？

本插件是 **VCP Agent Studio** 在 **VCPToolBox 侧的配套桥接插件**，需与反重力端主插件搭配使用。

VCP 原生的 `OneRing` 跨端流水与 `RAGDiaryPlugin` 记忆召回属于后端进程内消息预处理器，不直接对外暴露完整的 HTTP 读写接口或 `::Time / ::Group / ::Rerank+ / ::Truncate`、EPA 动态 K 等全套参数。`AntigravityBridge` 运行在 `vcp-main` 进程内部，**直接复用 VCP 原生单例**，在不改动 VCP 官方核心源码的前提下，将两项核心能力安全桥接给 Google Antigravity：

1. **原生 RAG 记忆召回桥接（`recall`）**：直接读取 `VCPToolBox/Agent/<角色>.txt` 中的原生记忆占位符配置，原样调用 `RAGDiaryPlugin.processMessages()`，100% 对齐 VCPChat 端的 `::Time / ::Group / ::RiverMemo / ::Rerank+ / ::Truncate`、EPA 动态 K、TDB 冷知识库与元思考 V3。
2. **OneRing 跨端短期流水互通（`read` / `record` / `list`）**：直接复用 `OneRingDB.js` 单例 SQLite 连接缓存与 `OneRingMemo.js`，实现 Antigravity ↔ VCPChat / 企微等端的双向跨端消息同步，零跨进程 SQLite 锁竞争。

---

## 安装与搭配使用

### 1. 安装到 VCPToolBox
将整个 `AntigravityBridge` 文件夹复制到你的 VCPToolBox 插件目录下：

```bash
cp -r vcp-plugins/AntigravityBridge /path/to/VCPToolBox/Plugin/AntigravityBridge
```

*(Windows 下直接复制到 `<你的 VCPToolBox 目录>\Plugin\AntigravityBridge` 即可。如果你此前安装过旧版 `OneRingBridge`，请先删除旧的 `Plugin/OneRingBridge` 目录。)*

### 2. 重启 VCPToolBox
重启后，VCPToolBox 会通过 HumanTool（默认端口 `6007`）自动加载并注册 `AntigravityBridge`。

### 3. 搭配反重力端使用
- 在 Google Antigravity 中安装并启用 [VCP Agent Studio](../../README.md)（`v1.5.1+`），在 `~/.vcp/vcp-studio-secrets.json` 中配置好 `humanToolUrl` 与 `humanToolToken`；
- 打开右侧 **VCP Agents** 面板，顶栏 **「桥接」** 指示灯亮绿即表示握手成功；
- 在角色管理页可按角色独立开关「原生 VCP 记忆桥接」「桥接·元思考 V3」「桥接·冷知识库」「桥接·旧版 V2 链」「桥接·月度时间线」。

> **平滑降级说明**：若暂未安装本插件或服务暂时不可用，反重力端被动记忆召回会自动无感回退到标准 `/v1/memory/search` 接口，不会阻塞正常对话。

---

## 支持的命令一览

| 命令 (`command`) | 作用 | 主要参数 |
| :--- | :--- | :--- |
| `recall` | 按 `VCPToolBox/Agent/<agentName>.txt` 原生配置执行 `RAGDiaryPlugin` 记忆召回 | `agentName`, `query`, `conversation`, `includeMetaV3`, `includeTdb`, `includeMetaV2`, `includeTimeline`, `maxChars` |
| `read` | 读取指定角色的 `OneRingMemo` 摘要与最近 `N` 条跨端消息流水 | `agentName`, `limit`（默认 10，最大 50） |
| `record` | 向指定角色的 OneRing 写入一条精炼跨端记录（默认 `frontendSource: "Antigravity"`） | `agentName`, `userText`, `assistantText`, `senderName`, `frontendSource` |
| `list` | 列出当前已有 OneRing 记录的所有角色名（同时用作健康检查） | 无 |

---

## 作者与许可

- **作者**：瑶序&冬竹子（翔）
- **开源协议**：[MIT](../../LICENSE)
