#!/usr/bin/env node
'use strict';

/**
 * vcp-agent-studio — Unified Stdio MCP Server + MCP App Resource Provider.
 *
 * Capabilities:
 *   - Side-pane & sidebar interactive UI (`ui://vcp-agent-studio/app.html`)
 *     for one-click VCP Agent avatar switching & multi-agent management.
 *   - Read-only RiverMemo search (`POST /v1/memory/search` on port 6005).
 *   - Bi-directional OneRing short-term sync & native RAG recall (`AntigravityBridge` via port 6007).
 *   - Shared-database ProjectForge (`ProjectForge` forwarded to live VCPChat via port 6007).
 *   - Generic VCP plugin calls (`DailyNote`, `TopicSponsor`, custom plugins via port 6007).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const {
    DEFAULT_CATEGORIES,
    formatAgentTitle,
    upsertTopic,
    updateTopic,
    deleteTopic,
    getTopicCounts,
    listTopicsByAgent
} = require('./topic-store');
const {
    normalizeToolCallRecord,
    filterAndNormalizeRecords
} = require('./tcr-utils');
const {
    hasGatewayConfig,
    resolveGatewayUrl,
    invokeProjectForgeV5
} = require('./projectforge-v5');

const SERVER_INFO = { name: 'vcp-agent-studio', version: '1.7.0' };
const PROTOCOL_VERSION = '2024-11-05';
const APP_URI = 'ui://vcp-agent-studio/app.html';

const PLUGIN_ROOT = process.env.VCP_STUDIO_PLUGIN_ROOT || path.resolve(__dirname, '..');
const AGENTS_DIR = path.join(PLUGIN_ROOT, 'agents');
const REGISTRY_PATH = path.join(AGENTS_DIR, 'registry.json');
const APP_HTML_PATH = process.env.VCP_STUDIO_APP_HTML || path.join(PLUGIN_ROOT, 'dist', 'app.html');
const SECRETS_PATH = process.env.VCP_STUDIO_SECRETS || path.join(os.homedir(), '.vcp', 'vcp-studio-secrets.json');

function readJsonSafe(filePath, fallback = null) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
        return fallback;
    }
}

function loadSecrets() {
    const raw = readJsonSafe(SECRETS_PATH, {}) || {};
    return {
        vcpUrl: String(raw.vcpUrl || 'http://127.0.0.1:6005').replace(/\/+$/, ''),
        humanToolUrl: String(raw.humanToolUrl || 'http://127.0.0.1:6007').replace(/\/+$/, ''),
        memoryToken: String(raw.memoryToken || '').trim(),
        humanToolToken: String(raw.humanToolToken || '').trim(),
        vcpToolBoxRoot: String(raw.vcpToolBoxRoot || ''),
        vcpChatRoot: String(raw.vcpChatRoot || ''),
        forgeGatewayUrl: String(raw.forgeGatewayUrl || '').trim().replace(/\/+$/, ''),
        forgeGatewayPort: raw.forgeGatewayPort ?? null,
        forgeGatewayToken: String(raw.forgeGatewayToken || '').trim()
    };
}

function isEndpointAllowed(url) {
    try {
        const u = new URL(url);
        if (u.protocol === 'https:') return true;
        if (u.protocol !== 'http:') return false;
        const h = u.hostname.toLowerCase();
        return h === 'localhost' || h === '::1' || h === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(h);
    } catch {
        return false;
    }
}

function loadRegistry() {
    const reg = readJsonSafe(REGISTRY_PATH, { activeAgent: '', defaultUserName: 'User', agents: [] });
    if (!Array.isArray(reg.agents)) reg.agents = [];
    return reg;
}

function saveRegistry(reg) {
    fs.mkdirSync(AGENTS_DIR, { recursive: true });
    const tmp = `${REGISTRY_PATH}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(reg, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, REGISTRY_PATH);
}

function findAgent(reg, nameOrId) {
    if (!nameOrId) {
        return reg.agents.find(a => a.name === reg.activeAgent || a.id === reg.activeAgent) || reg.agents[0] || null;
    }
    const q = String(nameOrId).trim();
    return reg.agents.find(a => a.name === q || a.id === q) || null;
}

function sanitizeFileSegment(name) {
    return String(name || '').trim().replace(/[\\/:*?"<>|\r\n]/g, '_');
}

function readPersona(agent) {
    if (!agent?.personaFile) return '';
    const p = path.join(AGENTS_DIR, path.basename(agent.personaFile));
    try {
        return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    } catch {
        return '';
    }
}

function readAvatarDataUri(avatarPath) {
    if (!avatarPath) return null;
    try {
        if (!fs.existsSync(avatarPath)) return null;
        const stat = fs.statSync(avatarPath);
        if (stat.size > 400 * 1024) return null;
        const ext = path.extname(avatarPath).toLowerCase();
        const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
            : ext === '.webp' ? 'image/webp'
            : 'image/png';
        const b64 = fs.readFileSync(avatarPath).toString('base64');
        return `data:${mime};base64,${b64}`;
    } catch {
        return null;
    }
}

function listAvailableDiaries(secrets) {
    try {
        const dir = path.join(secrets.vcpToolBoxRoot, 'dailynote');
        if (!fs.existsSync(dir)) return [];
        return fs.readdirSync(dir, { withFileTypes: true })
            .filter(d => d.isDirectory())
            .map(d => d.name)
            .filter(name => name && name.trim() === name && !name.startsWith('.'))
            .sort((a, b) => a.localeCompare(b, 'zh-CN'));
    } catch {
        return [];
    }
}

function listImportableVcpAgents(secrets) {
    try {
        const dir = path.join(secrets.vcpToolBoxRoot, 'Agent');
        if (!fs.existsSync(dir)) return [];
        return fs.readdirSync(dir, { withFileTypes: true })
            .filter(f => f.isFile() && f.name.toLowerCase().endsWith('.txt'))
            .map(f => f.name.slice(0, -4))
            .filter(n => n && !n.startsWith('Dream') && !n.startsWith('Tag'))
            .sort((a, b) => a.localeCompare(b, 'zh-CN'));
    } catch {
        return [];
    }
}

function cleanVcpPersonaText(agentName, rawText) {
    let text = String(rawText || '');
    text = text.replace(/<---VCP记忆思维区Start--->[\s\S]*?<---VCP记忆思维区End--->/g, '');
    text = text.replace(/##\s*核心视觉交互协议[\s\S]*?(?=\n##\s|\n我是你的主人|\n————|$)/g, '');
    text = text.replace(/————工具箱————[\s\S]*?(?=\n##\s*自主学习|\n##\s*运行原则|$)/g, '');
    text = text.replace(/\{\{[^}]+\}\}/g, '');
    text = text.replace(/\[\[[^\]]+\]\]/g, '');
    text = text.replace(/《《[^》]+》》/g, '');
    text = text.replace(/默认\s*archery\s*:\s*no_reply[。.]?/gi, '');
    text = text.replace(/archery\s*:\s*(?:「始」)?no_reply(?:「末」)?,?/gi, '');
    text = text.replace(/\n{3,}/g, '\n\n').trim();
    const header = `# ${agentName} — 反重力端精简人设\n\n> 已自动去除 VCP 专属占位符与 HTML 配色标签；使用干净 Markdown 表达。\n> 反重力工具契约：长期记忆除每轮被动召回外，深挖调 \`vcp_memory_search(agentName="${agentName}")\`；写/改日记首选 \`vcp_diary_write(agentName="${agentName}")\`；V工程同库施工调 \`vcp_projectforge(agentName="${agentName}")\`；OneRing 常规回合自动回写，特殊节点可手动调 \`vcp_onering_sync(agentName="${agentName}")\`。\n\n`;
    return header + text + '\n';
}

async function fetchJsonWithTimeout(url, options, timeoutMs = 15000) {
    if (!isEndpointAllowed(url)) {
        throw new Error(`Blocked non-loopback HTTP endpoint: ${url}`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { ...options, redirect: 'error', signal: controller.signal });
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = text; }
        return { ok: res.ok, status: res.status, data };
    } finally {
        clearTimeout(timer);
    }
}

async function callHumanTool(toolName, args, timeoutMs = 60000) {
    const secrets = loadSecrets();
    if (!secrets.humanToolToken) {
        throw new Error('HumanTool token is not configured in vcp-studio-secrets.json.');
    }
    const res = await fetchJsonWithTimeout(
        `${secrets.humanToolUrl}/v1/human/tool`,
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${secrets.humanToolToken}`
            },
            body: JSON.stringify({ name: toolName, arguments: args || {} })
        },
        timeoutMs
    );
    if (!res.ok) {
        const detail = typeof res.data === 'object' ? JSON.stringify(res.data) : String(res.data || '');
        throw new Error(`HumanTool ${toolName} failed (HTTP ${res.status}): ${detail}`);
    }
    return res.data;
}

async function callMemorySearch(body, timeoutMs = 15000) {
    const secrets = loadSecrets();
    if (!secrets.memoryToken) {
        throw new Error('Memory read token is not configured in vcp-studio-secrets.json.');
    }
    const res = await fetchJsonWithTimeout(
        `${secrets.vcpUrl}/v1/memory/search`,
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${secrets.memoryToken}`
            },
            body: JSON.stringify(body)
        },
        timeoutMs
    );
    if (!res.ok) {
        const hints = {
            400: 'Invalid request payload',
            401: 'Token rejected (check MEMORY_READ_GRANTS)',
            403: 'Requested diary outside MEMORY_READ_GRANTS scope',
            404: '/v1/memory/search not registered (check config.env & restart vcp-main)',
            503: 'Memory search temporarily unavailable'
        };
        throw new Error(`Memory search failed (HTTP ${res.status}): ${hints[res.status] || 'request error'}`);
    }
    return res.data;
}

const DEFAULT_AGENTSOUL_V8_DIR = '';

function resolveAgentSoulRoot(secrets = {}) {
    const candidates = [
        process.env.VCP_AGENTSOUL_V8_DIR,
        secrets.vcpToolBoxRoot ? path.join(secrets.vcpToolBoxRoot, 'Plugin', 'AgentSoulV8') : '',
        secrets.vcpToolBoxRoot ? path.join(secrets.vcpToolBoxRoot, 'Plugin', 'AgentSoul') : '',
        DEFAULT_AGENTSOUL_V8_DIR
    ].filter(Boolean);
    for (const dir of candidates) {
        if (fs.existsSync(path.join(dir, 'store', 'db.js')) && fs.existsSync(path.join(dir, 'data', 'agentsoul.sqlite'))) {
            return dir;
        }
    }
    return '';
}

function readAgentSoulConfigMap(envPath) {
    const out = {};
    try {
        if (!fs.existsSync(envPath)) return out;
        for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || line.startsWith('#')) continue;
            const idx = line.indexOf('=');
            if (idx === -1) continue;
            out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
        }
    } catch {
        // ignore unreadable config.env
    }
    return out;
}

function computeQuadrantLabel(valence, arousal, hasStars) {
    if (!hasStars) return '心境平和';
    const v = Number((Number(valence) || 0).toFixed(2));
    const a = Number((Number(arousal) || 0.3).toFixed(2));
    if (v >= 0) return a >= 0.45 ? '欢喜 · 激荡' : '温润 · 安宁';
    return a >= 0.45 ? '紧绷 · 焦灼' : '低回 · 牵挂';
}

function readLocalAgentSoulStatus(agentName, secrets = {}) {
    const soulRoot = resolveAgentSoulRoot(secrets);
    if (!soulRoot) return null;
    const dbPath = path.join(soulRoot, 'data', 'agentsoul.sqlite');
    const managerUrl = `${secrets.vcpUrl || 'http://127.0.0.1:6005'}/AdminPanel/agent-soul-manager?agent=${encodeURIComponent(agentName)}&tab=mood`;
    const cfgMap = readAgentSoulConfigMap(path.join(soulRoot, 'config.env'));
    const enabledList = String(cfgMap.AGENTSOUL_ENABLED_AGENTS || '').split(',').map(s => s.trim()).filter(Boolean);
    const enabled = enabledList.length === 0 || enabledList.includes(agentName);

    let store = null;
    try {
        const { openSoulDb } = require(path.join(soulRoot, 'store', 'db.js'));
        const coreAffect = require(path.join(soulRoot, 'core', 'affect.js'));
        const now = Date.now();
        store = openSoulDb(dbPath, { clock: () => now });
        const meta = store.getMeta(agentName);
        const allAffects = store.listAffects(agentName, { includeResolved: true });
        const proj = coreAffect.projectAffects(allAffects, now);
        const astrolabe = coreAffect.buildAstrolabeNodes(allAffects, now, 6);
        const baseMultimodal = coreAffect.getMultimodalMoodSnapshot(allAffects, now);
        const multimodal = {
            ...baseMultimodal,
            quadrantLabel: computeQuadrantLabel(baseMultimodal.valence, baseMultimodal.arousal, astrolabe.length > 0)
        };
        const openThreads = store.listThreads(agentName, { statuses: ['open'], now });
        const pendingPills = store.listPendingPills(agentName);
        const milestones = store.getUpcomingMilestones(agentName, now);
        const factsCount = store.listFacts(agentName, { now }).length;
        const experiencesCount = store.listExperiences(agentName, { statuses: ['active', 'trial'] }).length;
        const interests = store.listInterests(agentName, { statuses: ['active'] });

        return {
            available: true,
            source: 'local',
            enabled,
            paused: meta?.paused === 1,
            agentName,
            turnCount: meta?.turn_count || 0,
            lastUserAt: meta?.last_user_at ? new Date(meta.last_user_at).toISOString() : null,
            multimodal,
            affects: {
                active: (proj.active || []).slice(0, 8),
                echo: (proj.echo || []).slice(0, 4),
                astrolabe
            },
            threads: openThreads.slice(0, 5),
            openThreadsCount: openThreads.length,
            pills: pendingPills.slice(0, 3),
            pendingPillsCount: pendingPills.length,
            milestones: milestones.slice(0, 3),
            factsCount,
            experiencesCount,
            interestsCount: interests.length,
            managerUrl,
            fetchedAt: new Date(now).toISOString()
        };
    } catch {
        return null;
    } finally {
        try { store?.close?.(); } catch { /* ignore */ }
    }
}

async function fetchAgentSoulStatus(agentName, secrets = {}) {
    const local = readLocalAgentSoulStatus(agentName, secrets);
    if (local) return local;

    const token = secrets.memoryToken || secrets.humanToolToken;
    const baseUrl = String(secrets.vcpUrl || 'http://127.0.0.1:6005').replace(/\/+$/, '');
    const managerUrl = `${baseUrl}/AdminPanel/agent-soul-manager?agent=${encodeURIComponent(agentName)}&tab=mood`;
    if (!token) {
        return { available: false, agentName, managerUrl, error: '未发现本地 AgentSoul 数据库且未配置访问令牌。' };
    }
    const res = await fetchJsonWithTimeout(
        `${baseUrl}/v1/agentsoul/status?agent=${encodeURIComponent(agentName)}`,
        { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
        5000
    );
    if (!res.ok || !res.data || res.data.status !== 'success') {
        return { available: false, agentName, managerUrl, error: `AgentSoul 状态接口不可用（HTTP ${res.status}）。` };
    }
    const focus = res.data.focus;
    const summary = Array.isArray(res.data.agents) ? res.data.agents.find(a => a.name === agentName) : null;
    if (!focus) {
        return { available: true, source: 'http', enabled: Boolean(summary), paused: Boolean(summary?.paused), agentName, turnCount: 0, multimodal: null, affects: { active: [], echo: [], astrolabe: [] }, threads: [], openThreadsCount: 0, pills: [], pendingPillsCount: 0, milestones: [], factsCount: 0, experiencesCount: 0, interestsCount: 0, managerUrl, fetchedAt: res.data.timestamp || new Date().toISOString() };
    }
    const rawMm = focus.multimodal || summary?.multimodal || null;
    const astroList = Array.isArray(focus.affects?.astrolabe) ? focus.affects.astrolabe : [];
    const multimodal = rawMm ? {
        ...rawMm,
        quadrantLabel: rawMm.quadrantLabel || computeQuadrantLabel(rawMm.valence, rawMm.arousal, astroList.length > 0)
    } : null;
    return {
        available: true,
        source: 'http',
        enabled: true,
        paused: Boolean(focus.paused),
        agentName: focus.agentId || agentName,
        turnCount: focus.turnCount || 0,
        lastUserAt: focus.lastUserAt || null,
        multimodal,
        affects: {
            active: (focus.affects?.active || []).slice(0, 8),
            echo: (focus.affects?.echo || []).slice(0, 4),
            astrolabe: astroList
        },
        threads: (focus.threads || []).slice(0, 5),
        openThreadsCount: focus.openThreadsCount ?? (focus.threads?.length || 0),
        pills: (focus.pills || []).slice(0, 3),
        pendingPillsCount: focus.pendingPillsCount ?? (focus.pills?.length || 0),
        milestones: (focus.milestones || []).slice(0, 3),
        factsCount: summary?.factsCount ?? 0,
        experiencesCount: focus.experiencesCount ?? 0,
        interestsCount: focus.interestsCount ?? 0,
        managerUrl,
        fetchedAt: res.data.timestamp || new Date().toISOString()
    };
}

async function probeHealth() {
    const secrets = loadSecrets();
    const health = { memoryApi: false, humanTool: false, projectForge: false, projectForgeMode: 'offline', antigravityBridge: false, agentSoul: false };
    health.agentSoul = Boolean(resolveAgentSoulRoot(secrets));

    try {
        const r = await fetchJsonWithTimeout(`${secrets.vcpUrl}/v1/memory/search`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${secrets.memoryToken}` },
            body: JSON.stringify({})
        }, 3000);
        // 400 means route is registered AND token authenticated!
        health.memoryApi = (r.status === 400 || r.status === 200);
    } catch { health.memoryApi = false; }

    try {
        const r = await callHumanTool('AntigravityBridge', { command: 'list' }, 4000);
        health.humanTool = true;
        health.antigravityBridge = (r?.status === 'success' || Boolean(r?.result));
    } catch (err) {
        if (String(err.message).includes('HTTP 4') || String(err.message).includes('HTTP 5')) {
            health.humanTool = true;
        }
    }

    if (hasGatewayConfig(secrets)) {
        try {
            const gwToken = secrets.forgeGatewayToken || String(process.env.PROJECTFORGE_MCP_TOKEN || '').trim();
            const gwRes = await fetchJsonWithTimeout(`${resolveGatewayUrl(secrets)}/projectforge/mcp`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${gwToken}` },
                body: JSON.stringify({ name: 'pf_list_workspaces', args: { maid: 'health-probe' } })
            }, 3000);
            if (gwRes.ok) {
                health.projectForge = true;
                health.projectForgeMode = 'gateway';
            }
        } catch { /* fallback to HumanTool probe below */ }
    }

    if (!health.projectForge && health.humanTool) {
        try {
            const pf = await callHumanTool('ProjectForge', { command: 'ListWorkspaces', maid: 'health-probe' }, 5000);
            if (pf && pf.status !== 'error') {
                health.projectForge = true;
                health.projectForgeMode = 'humantool';
            }
        } catch { health.projectForge = false; }
    }
    return health;
}

function unwrapToolPayload(raw) {
    if (raw && typeof raw === 'object' && typeof raw.result === 'string') {
        try { return JSON.parse(raw.result); } catch { return raw.result; }
    }
    return raw;
}

// --- Antigravity Local ConversationService (Topic Management) ---
function getConversationServiceAuth() {
    const addr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
    const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
    return { available: Boolean(addr && csrf), addr, csrf };
}

async function callConversationService(method, body = {}) {
    const { available, addr, csrf } = getConversationServiceAuth();
    if (!available) {
        throw new Error('ConversationService unavailable in MCP environment (ANTIGRAVITY_LS_ADDRESS / CSRF token missing).');
    }
    const res = await fetchJsonWithTimeout(
        `http://${addr}/product.v1.ConversationService/${method}`,
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Connect-Protocol-Version': '1',
                'x-antigravity-csrf-token': csrf
            },
            body: JSON.stringify(body)
        },
        10000
    );
    if (!res.ok) {
        const detail = typeof res.data === 'object' ? JSON.stringify(res.data) : String(res.data || '');
        throw new Error(`ConversationService.${method} failed (HTTP ${res.status}): ${detail}`);
    }
    return res.data;
}

function agentTopicTag(agentName) {
    return `vcp-agent:${String(agentName || '').trim()}`;
}

function isConversationOwnedByAgent(conv, agentName) {
    if (!conv || !agentName) return false;
    const tag = agentTopicTag(agentName);
    const metaTags = Array.isArray(conv.metadata?.tags) ? conv.metadata.tags : [];
    const annTags = Array.isArray(conv.annotations?.tags) ? conv.annotations.tags : [];
    if (metaTags.includes(tag) || annTags.includes(tag)) return true;
    const title = String(conv.annotations?.title || '').trim();
    return title.startsWith(`[${agentName}]`);
}

function formatConversationItem(conv) {
    const title = String(conv.annotations?.title || conv.state?.summary || '(未命名话题)').trim();
    return {
        id: conv.id,
        title,
        pinned: Boolean(conv.annotations?.pinned),
        starred: Boolean(conv.annotations?.starred),
        archived: Boolean(conv.annotations?.archived),
        runState: conv.state?.runState || 'RUN_STATE_IDLE',
        updateTime: conv.state?.updateTime || conv.metadata?.createTime || '',
        tags: [...new Set([
            ...(Array.isArray(conv.metadata?.tags) ? conv.metadata.tags : []),
            ...(Array.isArray(conv.annotations?.tags) ? conv.annotations.tags : [])
        ])]
    };
}

async function listAgentTopics(agentName, includeArchived = false) {
    const { available: liveSyncAvailable } = getConversationServiceAuth();
    if (liveSyncAvailable) {
        try {
            const data = await callConversationService('ListConversations', {
                pageSize: 100,
                includeArchived: true
            });
            const all = Array.isArray(data?.conversations) ? data.conversations : [];
            for (const c of all) {
                if (isConversationOwnedByAgent(c, agentName)) {
                    const item = formatConversationItem(c);
                    upsertTopic({
                        id: item.id,
                        agentName,
                        title: item.title,
                        pinned: item.pinned,
                        archived: item.archived,
                        updatedAt: item.updateTime || new Date().toISOString(),
                        leftSynced: item.title.startsWith(`[${agentName}]`)
                    });
                }
            }
        } catch { /* fall back cleanly to local topic store */ }
    }
    const local = listTopicsByAgent(agentName, { includeArchived });
    return {
        available: true,
        liveSyncAvailable,
        categories: local.categories,
        topics: local.topics,
        countsByAgent: local.countsByAgent,
        error: null
    };
}

function buildContextBlock(agent, personaText, oneRingData) {
    const lines = [
        `[VCP_AGENT_ACTIVE: ${agent.name}]`,
        `你当前已切换为 VCP Agent「${agent.name}」（${agent.title || 'VCP Agent'}）。你现在就是「${agent.name}」，请始终以她的身份、沟通风格和系统铁律直接回应用户（自我介绍时以「${agent.name}」自称，保持干净 Markdown，不输出 VCPChat HTML <span> 配色标签或 <<<[TOOL_REQUEST]>>> 文本块）。`,
        `工具路由（多窗口防串台：调用下列工具时务必显式带上 agentName="${agent.name}"）：`,
        `- 长期记忆：每轮已启用被动召回（${agent.passiveRecallEnabled === false ? '当前关闭' : `开, k=${agent.passiveRecallK || agent.defaultK || 5}`}）；深挖/幽灵锚点主动调 vcp_memory_search(agentName="${agent.name}", ...)（默认日记本：${(agent.diaries || []).join('、') || '未配置'}）`,
        `- 写/改日记（首选一等工具）：vcp_diary_write(agentName="${agent.name}", ...)（自动日记：${agent.autoDiaryEnabled === false ? '当前关闭，禁止主动写入' : '开'}；默认目录「${agent.maid || agent.name}」）`,
        `- 灵魂状态与心境维护（首选一等工具）：vcp_agentsoul(agentName="${agent.name}", command="affect|thread|remember|pill|experience|interest|...", ...)`,
        `- V工程同库施工：vcp_projectforge(agentName="${agent.name}", ...)（固定署名 maid="${agent.maid || agent.name}"）`,
        `- 短期跨端流水：常规回合结束后自动同步 OneRing（${agent.oneRingEnabled === false || agent.autoOneRingSync === false ? '自动同步已关' : '自动同步开'}）；读取调 vcp_onering_read(agentName="${agent.name}")`,
        `- 话题台账管理：vcp_topics(agentName="${agent.name}", ...)`,
        `- 调用实录可见性：本轮如主动调用了 VCP 业务工具（vcp_call_tool / vcp_projectforge / vcp_diary_write / vcp_memory_search 等），在回复末尾附精简「> 🔧 VCP 调用实录」回执（工具·命令、状态、关键批次/文件与 tcr-ID，严禁贴大段原始 JSON）`,
        '',
        '--- 人设与行为铁律 ---',
        personaText.trim()
    ];

    if (oneRingData && typeof oneRingData === 'object') {
        lines.push('', '--- OneRing 跨端近期上下文（自动同步自 VCPChat/企微） ---');
        if (oneRingData.memo?.summary) {
            lines.push(`[OneRingMemo 短期摘要 (${oneRingData.memo.generatedAt || 'recent'})]`, oneRingData.memo.summary.trim());
        }
        if (Array.isArray(oneRingData.messages) && oneRingData.messages.length) {
            lines.push(`[最近 ${oneRingData.messages.length} 条跨端流水]`);
            for (const m of oneRingData.messages) {
                const who = m.senderName || (m.role === 'assistant' ? agent.name : 'User');
                const src = m.frontendSource ? `@${m.frontendSource}` : '';
                const snippet = String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 320);
                lines.push(`- [${m.timestamp || ''}] ${who}${src}: ${snippet}`);
            }
        } else if (!oneRingData.memo?.summary) {
            lines.push('(暂无近期 OneRing 流水记录)');
        }
    }
    return lines.join('\n');
}

async function buildFullState(includeHealth = true) {
    const reg = loadRegistry();
    const secrets = loadSecrets();
    const health = includeHealth ? await probeHealth() : null;
    const agents = reg.agents.map(a => ({
        ...a,
        avatarDataUri: readAvatarDataUri(a.avatarPath),
        personaText: readPersona(a)
    }));
    const active = findAgent(reg, reg.activeAgent);
    const topicState = active
        ? await listAgentTopics(active.name, false)
        : {
            available: true,
            liveSyncAvailable: getConversationServiceAuth().available,
            categories: DEFAULT_CATEGORIES,
            topics: [],
            countsByAgent: getTopicCounts(),
            error: null
        };
    return {
        activeAgent: reg.activeAgent,
        defaultUserName: reg.defaultUserName || 'User',
        agents,
        availableDiaries: listAvailableDiaries(secrets),
        importableVcpAgents: listImportableVcpAgents(secrets),
        health,
        topicsAvailable: true,
        liveSyncAvailable: Boolean(topicState.liveSyncAvailable),
        topicCategories: topicState.categories || DEFAULT_CATEGORIES,
        topicCounts: topicState.countsByAgent || {},
        topicsError: topicState.error,
        topics: topicState.topics
    };
}

// --- Tool Definitions ---
const TOOLS = [
    {
        name: 'vcp_open_agents_panel',
        title: 'VCP Agents',
        description: 'Open or refresh the interactive VCP Agents side-pane panel to view and switch between VCP Agents (avatar bar, per-agent persona/diaries, OneRing & ProjectForge status).',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        _meta: {
            ui: { resourceUri: APP_URI },
            'com.google.antigravity/ui': {
                entrypoints: [
                    { type: 'aux_pane', title: 'VCP Agents' },
                    { type: 'global', title: 'VCP Agents' }
                ]
            }
        }
    },
    {
        name: 'vcp_memory_search',
        description: 'Read-only RiverMemo semantic search across VCP diaries (`POST /v1/memory/search`). When `diaries` is omitted, uses the diaries bound to `agentName` or the currently active VCP Agent.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Semantic search query text.' },
                agentName: { type: 'string', description: 'Optional agent name whose default diaries should be searched.' },
                diaries: { type: 'array', items: { type: 'string' }, description: 'Optional explicit diary list override.' },
                k: { type: 'integer', minimum: 1, maximum: 100, description: 'Number of direct recall results (default from agent config).' },
                associate: { type: 'boolean', description: 'Enable cross-seed associative recall.' },
                coreTags: { type: 'array', items: { type: 'string' }, maxItems: 16, description: 'Optional ghost anchor tags.' },
                metaThinking: {
                    oneOf: [
                        { type: 'boolean' },
                        { type: 'object', properties: { pool: { type: 'string' }, group: { type: 'boolean' } }, additionalProperties: false }
                    ],
                    description: 'Optional MetaThinking V3 formula option.'
                }
            },
            required: ['query'],
            additionalProperties: false
        }
    },
    {
        name: 'vcp_diary_write',
        description: 'First-class VCP DailyNote writer/updater for long-term RiverMemo diaries. Automatically fills local date (YYYY-MM-DD), locks maid/folder by `agentName` to prevent cross-window mix-ups, prepends [HH:MM], and respects the agent\'s `autoDiaryEnabled` setting.',
        inputSchema: {
            type: 'object',
            properties: {
                agentName: { type: 'string', description: 'Owning VCP Agent name (required to prevent cross-window mix-ups, e.g. Nova / Alice).' },
                mode: { type: 'string', enum: ['create', 'update'], description: 'Operation mode: "create" (default) for a new diary or "update" to patch an existing diary.' },
                folder: { type: 'string', description: 'Optional diary folder (defaults to agent\'s own folder, e.g. Nova; use <Agent>的知识 / 公共的知识 for knowledge notes).' },
                title: { type: 'string', description: 'Short filename suffix for create (or optional filename filter for update).' },
                content: { type: 'string', description: 'Diary body text (for create). High information density, structured lists/insights; [HH:MM] is auto-prepended if omitted.' },
                tags: {
                    oneOf: [
                        { type: 'array', items: { type: 'string' } },
                        { type: 'string' }
                    ],
                    description: 'Ordered RiverMemo tags (for create): event/proper-noun first, mechanism/concept middle, category last.'
                },
                target: { type: 'string', description: 'Exact old text (>= 15 chars, unique) to replace when mode="update".' },
                replace: { type: 'string', description: 'Replacement text when mode="update".' },
                date: { type: 'string', description: 'Optional YYYY-MM-DD override (defaults to today\'s local date).' }
            },
            required: ['agentName'],
            additionalProperties: false
        }
    },
    {
        name: 'vcp_agentsoul',
        description: 'First-class AgentSoul 8.0 tool for live mood (affect), user facts/preferences (remember), open threads/agreements (thread), single-turn reminders (pill), habits (experience), interests/works (interest), leisure logs, milestones, and inspection. Always pass explicit `agentName` to prevent cross-window mix-ups.',
        inputSchema: {
            type: 'object',
            properties: {
                agentName: { type: 'string', description: 'Owning VCP Agent name (required to prevent cross-window mix-ups).' },
                command: {
                    type: 'string',
                    enum: ['affect', 'remember', 'thread', 'pill', 'experience', 'interest', 'leisure', 'milestone', 'reflect', 'metabolism', 'inspect', 'manage'],
                    description: 'AgentSoul command.'
                },
                action: { type: 'string', description: 'Sub-action (e.g. set|resolve|reappraise|list, open|update|resolve|no_follow_up|deferred|dismiss, add|support|promote|retire, add_work|update_work|read_work|withdraw_work, status|record|continue|cancel_continue, pause|resume|set_heartbeat).' },
                id: { type: 'string' },
                mood: { type: 'string' },
                reason: { type: 'string' },
                intensity: { type: 'number' },
                halfLifeHours: { type: 'number' },
                valence: { type: 'number' },
                arousal: { type: 'number' },
                threadId: { type: 'string' },
                category: { type: 'string' },
                key: { type: 'string' },
                value: { type: 'string' },
                scope: { type: 'string' },
                temporaryHours: { type: 'number' },
                userConfirmed: { type: 'boolean' },
                title: { type: 'string' },
                summary: { type: 'string' },
                kind: { type: 'string' },
                followUpAfterHours: { type: 'number' },
                text: { type: 'string' },
                source: { type: 'string' },
                scene: { type: 'string' },
                trigger: { type: 'string' },
                guidance: { type: 'string' },
                note: { type: 'string' },
                stage: { type: 'string' },
                originKind: { type: 'string' },
                fileName: { type: 'string' },
                contentText: { type: 'string' },
                mode: { type: 'string' },
                topic: { type: 'string' },
                afterHours: { type: 'number' },
                date: { type: 'string' },
                recurring: { type: 'boolean' },
                leadDays: { type: 'integer' },
                params: { type: 'object', description: 'Optional extra parameters forwarded directly to AgentSoul.' }
            },
            required: ['agentName', 'command'],
            additionalProperties: false
        }
    },
    {
        name: 'vcp_onering_read',
        description: 'Read short-term cross-client OneRingMemo summary and recent conversation messages (from VCPChat/WeCom/Antigravity) for the active or specified VCP Agent.',
        inputSchema: {
            type: 'object',
            properties: {
                agentName: { type: 'string', description: 'Agent name (defaults to currently active VCP Agent).' },
                limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Number of recent messages to read (default 10).' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'vcp_onering_sync',
        description: 'Write a concise summary of a completed turn/decision from Antigravity back into OneRing (`frontendSource="Antigravity"`) so the same Agent in VCPChat immediately knows what happened here. Keep text concise; never dump huge code diffs or raw terminal logs.',
        inputSchema: {
            type: 'object',
            properties: {
                agentName: { type: 'string', description: 'Agent name (defaults to currently active VCP Agent).' },
                userText: { type: 'string', description: 'Concise summary of the user request.' },
                assistantText: { type: 'string', description: 'Concise summary of actions taken, modified files / ProjectForge batch IDs, and conclusion.' },
                senderName: { type: 'string', description: 'Optional user display name (defaults to registry defaultUserName).' },
                frontendSource: { type: 'string', description: 'Source tag (defaults to "Antigravity").' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'vcp_projectforge',
        description: 'Call VCPChat live ProjectForge V5 (V工程), sharing the exact same `projectforge.db`. Supports dual-track transport: optional direct `forgeGateway` (set `forgeGatewayUrl`/`forgeGatewayPort` + `forgeGatewayToken`) with safe automatic fallback to VCPToolBox HumanTool (`:6007`). V5 highlights: `Query` (12 structural primitives + `q.stageEdit` dry-run capsule + `commit:true` & `reason` direct atomic write), `EditCode` (`edits` / `path=file#symbol` / cross-file atomic `files` batch / `capsuleId` + `draftEdits`/`fixes`/`acceptFix`), `UpdateHome` (project homepage sections & `main:true`), `References`, `MountRepo`/`ListMounts`/`RemoveMount`/`FederatedImpact`, `EvalSymbol`, `Bash`, and `Search` (via `forgeGateway`). Never blindly retry uncertain writes.',
        inputSchema: {
            type: 'object',
            properties: {
                command: { type: 'string', description: 'ProjectForge V5 command (PascalCase or pf_* alias): ListWorkspaces, ListProjects, SearchProjects, CreateProject, GetProject, RegisterWorkTopic, UpdateHome, UpdateTodos, ReadCode, Outline, FindSymbol, References, Trace, Query, EditCode, ResolveEdit, CreateFile, MoveFile, RemoveFile, MoveCode, CopyCode, SearchHistory, GetNodeDiff, Rollback, SubmitReport, MountRepo, ListMounts, RemoveMount, FederatedImpact, EvalSymbol, Bash, Search.' },
                agentName: { type: 'string', description: 'Optional VCP Agent name for deterministic maid signing across multi-conversation windows.' },
                transport: { type: 'string', enum: ['auto', 'gateway', 'humantool'], description: 'Transport mode (default "auto": uses direct forgeGateway when configured & supported, otherwise HumanTool).' },
                params: { type: 'object', description: 'Command parameters in camelCase (e.g. projectId, path, files, reason, edits, capsuleId, draftEdits, commit, ...).' }
            },
            required: ['command'],
            additionalProperties: false
        }
    },
    {
        name: 'vcp_call_tool',
        description: 'Call any enabled VCPToolBox plugin via HumanTool (e.g. DailyNote to create/update diaries, TopicSponsor to message VCPChat agents/groups, or custom plugins like GuanLan/DocxGenerator).',
        inputSchema: {
            type: 'object',
            properties: {
                toolName: { type: 'string', description: 'VCP plugin name (e.g. DailyNote, TopicSponsor, GuanLan).' },
                arguments: { type: 'object', description: 'Arguments object passed to the VCP plugin.' }
            },
            required: ['toolName', 'arguments'],
            additionalProperties: false
        }
    },
    {
        name: 'vcp_topics',
        description: 'Manage local VCP Agent topic registry (grouped by agent, 5-color VCP category markers, notes, delete protection, clickable conversation://<id> links) and sync with left-sidebar titles.',
        inputSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['list', 'create', 'register', 'sync', 'rename', 'update', 'pin', 'archive', 'delete'], description: 'Topic management operation.' },
                agentName: { type: 'string', description: 'Agent name (defaults to currently active VCP Agent).' },
                conversationId: { type: 'string', description: 'Target conversation ID (required for register/rename/update/pin/archive/delete).' },
                title: { type: 'string', description: 'Topic title (automatically prefixed with [AgentName]).' },
                categoryId: { type: 'string', enum: ['', 'project', 'knowledge', 'pending', 'pinned', 'archived'], description: 'VCP 5-color marker category ID.' },
                note: { type: 'string', description: 'Short note attached to the topic.' },
                deleteProtected: { type: 'boolean', description: 'Protect topic from accidental deletion.' },
                leftSynced: { type: 'boolean', description: 'Whether left-sidebar title is synced.' },
                items: {
                    type: 'array',
                    description: 'Batch items for action="sync": [{conversationId, agentName?, title, pinned?, archived?, updatedAt?, leftSynced?}]',
                    items: {
                        type: 'object',
                        properties: {
                            conversationId: { type: 'string' },
                            agentName: { type: 'string' },
                            title: { type: 'string' },
                            categoryId: { type: 'string' },
                            note: { type: 'string' },
                            pinned: { type: 'boolean' },
                            archived: { type: 'boolean' },
                            updatedAt: { type: 'string' },
                            leftSynced: { type: 'boolean' }
                        },
                        required: ['conversationId']
                    }
                },
                value: { type: 'boolean', description: 'Boolean flag for pin/archive or includeArchived when listing.' }
            },
            required: ['action'],
            additionalProperties: false
        }
    },
    // --- App-only management tools (hidden from model) ---
    {
        name: 'vcp_studio_list_topics',
        description: 'App-only: list topics belonging to the specified VCP Agent from local topic store.',
        inputSchema: {
            type: 'object',
            properties: {
                agentName: { type: 'string' },
                includeArchived: { type: 'boolean' }
            },
            required: ['agentName'],
            additionalProperties: false
        },
        _meta: { ui: { visibility: ['app'] } }
    },
    {
        name: 'vcp_studio_register_topic',
        description: 'App-only: register a newly opened conversation into the local VCP topic store.',
        inputSchema: {
            type: 'object',
            properties: {
                agentName: { type: 'string' },
                conversationId: { type: 'string' },
                title: { type: 'string' },
                categoryId: { type: 'string' },
                note: { type: 'string' },
                includeArchived: { type: 'boolean' }
            },
            required: ['agentName', 'conversationId'],
            additionalProperties: false
        },
        _meta: { ui: { visibility: ['app'] } }
    },
    {
        name: 'vcp_studio_create_topic',
        description: 'App-only: create a new Antigravity conversation owned by the specified VCP Agent.',
        inputSchema: {
            type: 'object',
            properties: {
                agentName: { type: 'string' },
                title: { type: 'string' },
                categoryId: { type: 'string' },
                note: { type: 'string' }
            },
            required: ['agentName'],
            additionalProperties: false
        },
        _meta: { ui: { visibility: ['app'] } }
    },
    {
        name: 'vcp_studio_update_topic',
        description: 'App-only: update title, categoryId, note, pinned, archived, or deleteProtected on a topic.',
        inputSchema: {
            type: 'object',
            properties: {
                agentName: { type: 'string' },
                conversationId: { type: 'string' },
                title: { type: 'string' },
                categoryId: { type: 'string' },
                note: { type: 'string' },
                pinned: { type: 'boolean' },
                archived: { type: 'boolean' },
                deleteProtected: { type: 'boolean' },
                includeArchived: { type: 'boolean' }
            },
            required: ['agentName', 'conversationId'],
            additionalProperties: false
        },
        _meta: { ui: { visibility: ['app'] } }
    },
    {
        name: 'vcp_studio_delete_topic',
        description: 'App-only: remove a topic from local topic store (respects deleteProtected lock).',
        inputSchema: {
            type: 'object',
            properties: {
                agentName: { type: 'string' },
                conversationId: { type: 'string' },
                force: { type: 'boolean' },
                includeArchived: { type: 'boolean' }
            },
            required: ['agentName', 'conversationId'],
            additionalProperties: false
        },
        _meta: { ui: { visibility: ['app'] } }
    },
    {
        name: 'vcp_studio_get_state',
        description: 'App-only: fetch full VCP Agent Studio state including avatars, diaries, importable agents, and live health.',
        inputSchema: {
            type: 'object',
            properties: { skipHealth: { type: 'boolean' } },
            additionalProperties: false
        },
        _meta: { ui: { visibility: ['app'] } }
    },
    {
        name: 'vcp_studio_activate_agent',
        description: 'App-only: set active VCP Agent and assemble persona + live OneRing context block for updateModelContext / new conversation.',
        inputSchema: {
            type: 'object',
            properties: {
                agentName: { type: 'string' },
                includeOneRing: { type: 'boolean' }
            },
            required: ['agentName'],
            additionalProperties: false
        },
        _meta: { ui: { visibility: ['app'] } }
    },
    {
        name: 'vcp_studio_save_agent',
        description: 'App-only: create or update an agent entry and its persona markdown file inside the plugin.',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string' },
                title: { type: 'string' },
                accentColor: { type: 'string' },
                maid: { type: 'string' },
                avatarPath: { type: 'string' },
                diaries: { type: 'array', items: { type: 'string' } },
                oneRingEnabled: { type: 'boolean' },
                autoOneRingSync: { type: 'boolean' },
                passiveRecallEnabled: { type: 'boolean' },
                passiveRecallK: { type: 'integer' },
                autoDiaryEnabled: { type: 'boolean' },
                oneRingReadLimit: { type: 'integer' },
                defaultK: { type: 'integer' },
                defaultAssociate: { type: 'boolean' },
                coreTags: { type: 'array', items: { type: 'string' }, maxItems: 16 },
                metaThinkingEnabled: { type: 'boolean' },
                metaThinkingPool: { type: 'string' },
                metaThinkingGroup: { type: 'boolean' },
                personaRefreshEnabled: { type: 'boolean' },
                personaRefreshInterval: { type: 'integer', minimum: 0, maximum: 50 },
                nativeRagBridgeEnabled: { type: 'boolean' },
                nativeRagIncludeMetaV3: { type: 'boolean' },
                nativeRagIncludeTdb: { type: 'boolean' },
                nativeRagIncludeMetaV2: { type: 'boolean' },
                nativeRagIncludeTimeline: { type: 'boolean' },
                personaText: { type: 'string' }
            },
            required: ['name'],
            additionalProperties: false
        },
        _meta: { ui: { visibility: ['app'] } }
    },
    {
        name: 'vcp_studio_import_vcp_agent',
        description: 'App-only: import an agent from VCPToolBox/Agent/<name>.txt, clean VCP placeholders/HTML tags, auto-match avatar and default diaries.',
        inputSchema: {
            type: 'object',
            properties: { vcpAgentName: { type: 'string' } },
            required: ['vcpAgentName'],
            additionalProperties: false
        },
        _meta: { ui: { visibility: ['app'] } }
    },
    {
        name: 'vcp_studio_delete_agent',
        description: 'App-only: remove an agent from plugin registry (does not modify VCP files).',
        inputSchema: {
            type: 'object',
            properties: { agentName: { type: 'string' } },
            required: ['agentName'],
            additionalProperties: false
        },
        _meta: { ui: { visibility: ['app'] } }
    },
    {
        name: 'vcp_studio_list_tool_calls',
        description: 'App-only: query recent VCP tool call records from VCPToolBox ToolCallRecordQuery for the live feed in the side pane.',
        inputSchema: {
            type: 'object',
            properties: {
                scope: { type: 'string', enum: ['all', 'antigravity', 'agent'] },
                agentName: { type: 'string' },
                includeOneRing: { type: 'boolean' },
                status: { type: 'string', enum: ['all', 'success', 'failure', 'running'] },
                toolName: { type: 'string' },
                search: { type: 'string' },
                limit: { type: 'integer', minimum: 1, maximum: 100 }
            },
            additionalProperties: false
        },
        _meta: { ui: { visibility: ['app'] } }
    },
    {
        name: 'vcp_studio_get_tool_call_detail',
        description: 'App-only: fetch full untruncated call/return details for a single VCP tool call record ID (tcr-...).',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string' }
            },
            required: ['id'],
            additionalProperties: false
        },
        _meta: { ui: { visibility: ['app'] } }
    },
    {
        name: 'vcp_studio_get_onering',
        description: 'App-only: fetch recent OneRing cross-client messages and memo preview for an agent in the side pane.',
        inputSchema: {
            type: 'object',
            properties: {
                agentName: { type: 'string' },
                limit: { type: 'integer', minimum: 1, maximum: 20 }
            },
            additionalProperties: false
        },
        _meta: { ui: { visibility: ['app'] } }
    },
    {
        name: 'vcp_studio_get_agentsoul',
        description: 'App-only: fetch live AgentSoul 8.0 mood, astrolabe nodes, threads, pills, milestones, and manager URL for the side pane.',
        inputSchema: {
            type: 'object',
            properties: {
                agentName: { type: 'string' }
            },
            additionalProperties: false
        },
        _meta: { ui: { visibility: ['app'] } }
    }
];

async function handleToolCall(name, args = {}) {
    if (name === 'vcp_open_agents_panel') {
        const state = await buildFullState(true);
        const active = findAgent(state, state.activeAgent);
        const summary = `VCP Agents Studio ready. Active agent: ${active ? active.name : '(none)'} | Total configured: ${state.agents.length} | Health: memory=${state.health.memoryApi}, humanTool=${state.health.humanTool}, projectForge=${state.health.projectForge}.`;
        return {
            content: [{ type: 'text', text: summary }],
            structuredContent: state
        };
    }

    if (name === 'vcp_memory_search') {
        const reg = loadRegistry();
        const agent = findAgent(reg, args.agentName);
        const query = String(args.query || '').trim();
        if (!query) return { isError: true, content: [{ type: 'text', text: 'Parameter "query" must be non-empty.' }] };

        const diaries = Array.isArray(args.diaries) && args.diaries.length
            ? args.diaries.map(s => String(s || '').trim()).filter(Boolean)
            : (agent?.diaries || []);
        if (!diaries.length) {
            return { isError: true, content: [{ type: 'text', text: 'No diaries specified or bound to the active agent.' }] };
        }

        const body = {
            query,
            diaries: [...new Set(diaries)],
            k: Number.isSafeInteger(args.k) ? Math.max(1, Math.min(100, args.k)) : (agent?.defaultK || 5),
            associate: typeof args.associate === 'boolean' ? args.associate : Boolean(agent?.defaultAssociate)
        };
        const effectiveCoreTags = Array.isArray(args.coreTags) && args.coreTags.length
            ? args.coreTags
            : (Array.isArray(agent?.coreTags) ? agent.coreTags : []);
        const cleanCoreTags = effectiveCoreTags.map(s => String(s || '').trim()).filter(Boolean).slice(0, 16);
        if (cleanCoreTags.length) {
            body.coreTags = cleanCoreTags;
        }
        if (args.metaThinking !== undefined) {
            body.metaThinking = args.metaThinking;
        } else if (agent?.metaThinkingEnabled) {
            const mt = {};
            if (typeof agent.metaThinkingPool === 'string' && agent.metaThinkingPool.trim()) {
                mt.pool = agent.metaThinkingPool.trim();
            }
            if (agent.metaThinkingGroup) mt.group = true;
            body.metaThinking = Object.keys(mt).length ? mt : true;
        }
        let data;
        try {
            data = await callMemorySearch(body);
        } catch (err) {
            if (body.metaThinking !== undefined && /403|forbidden|scope/i.test(String(err?.message || ''))) {
                const fallbackBody = { ...body };
                delete fallbackBody.metaThinking;
                data = await callMemorySearch(fallbackBody);
            } else {
                throw err;
            }
        }
        return {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            structuredContent: data
        };
    }

    if (name === 'vcp_diary_write') {
        const reg = loadRegistry();
        const agent = findAgent(reg, args.agentName);
        const ownerName = agent ? agent.name : String(args.agentName || '').trim();
        if (!ownerName) {
            return { isError: true, content: [{ type: 'text', text: 'Missing agentName for vcp_diary_write.' }] };
        }
        if (agent && agent.autoDiaryEnabled === false) {
            return {
                isError: true,
                content: [{ type: 'text', text: `「${ownerName}」当前已在右侧面板关闭「允许主动写日记」，已拦截写入。如需落盘请先在配置中开启。` }]
            };
        }

        const maid = agent?.maid || ownerName;
        const folder = String(args.folder || '').trim() || maid;
        const mode = args.mode === 'update' ? 'update' : 'create';

        if (mode === 'update') {
            const target = String(args.target || '');
            const replace = String(args.replace ?? '');
            if (target.length < 15) {
                return { isError: true, content: [{ type: 'text', text: 'DailyNote update requires "target" with at least 15 characters.' }] };
            }
            const dnArgs = { command: 'update', folder, maid, target, replace };
            if (typeof args.title === 'string' && args.title.trim()) {
                dnArgs.fileName = args.title.trim();
            }
            const raw = await callHumanTool('DailyNote', dnArgs, 115000);
            const text = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
            return { isError: raw?.status === 'error', content: [{ type: 'text', text }] };
        }

        const rawContent = String(args.content || '').trim();
        if (!rawContent) {
            return { isError: true, content: [{ type: 'text', text: 'DailyNote create requires non-empty "content".' }] };
        }

        const now = new Date();
        const pad = n => String(n).padStart(2, '0');
        const dateStr = (typeof args.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.date.trim()))
            ? args.date.trim()
            : `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
        const hhmm = `[${pad(now.getHours())}:${pad(now.getMinutes())}]`;
        const contentWithTime = /^\[\d{2}:\d{2}\]/.test(rawContent) ? rawContent : `${hhmm}\n${rawContent}`;

        let tagStr = '';
        if (Array.isArray(args.tags)) {
            tagStr = args.tags.map(s => String(s || '').trim()).filter(Boolean).join(', ');
        } else if (typeof args.tags === 'string') {
            tagStr = args.tags.replace(/^Tag\s*[:：]\s*/i, '').trim();
        }
        if (!tagStr && !/(?:^|\n)Tag\s*:/i.test(contentWithTime)) {
            return { isError: true, content: [{ type: 'text', text: 'DailyNote create requires "tags" (array or comma-separated string) for RiverMemo indexing.' }] };
        }

        const dnArgs = {
            command: 'create',
            folder,
            maid,
            Date: dateStr,
            Content: contentWithTime
        };
        if (typeof args.title === 'string' && args.title.trim()) {
            dnArgs.fileName = sanitizeFileSegment(args.title.trim()).slice(0, 64);
        }
        if (tagStr) dnArgs.Tag = tagStr;

        const raw = await callHumanTool('DailyNote', dnArgs, 115000);
        const text = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
        return { isError: raw?.status === 'error', content: [{ type: 'text', text }] };
    }

    if (name === 'vcp_agentsoul') {
        const reg = loadRegistry();
        const agent = findAgent(reg, args.agentName);
        const ownerName = agent ? agent.name : String(args.agentName || '').trim();
        if (!ownerName) {
            return { isError: true, content: [{ type: 'text', text: 'Missing agentName for vcp_agentsoul.' }] };
        }
        const extra = (args.params && typeof args.params === 'object') ? args.params : {};
        const payload = { ...extra, ...args, agentName: ownerName, maid: agent?.maid || ownerName };
        delete payload.params;
        const raw = await callHumanTool('AgentSoul', payload, 30000);
        const parsed = unwrapToolPayload(raw);
        const text = typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2);
        return {
            isError: raw?.status === 'error' || parsed?.status === 'error',
            content: [{ type: 'text', text }],
            structuredContent: typeof parsed === 'object' && parsed ? parsed : { raw: parsed }
        };
    }

    if (name === 'vcp_onering_read') {
        const reg = loadRegistry();
        const agent = findAgent(reg, args.agentName);
        const target = String(args.agentName || agent?.name || '').trim();
        if (!target) return { isError: true, content: [{ type: 'text', text: 'No agentName provided or active.' }] };
        const limit = Number.isSafeInteger(args.limit) ? args.limit : (agent?.oneRingReadLimit || 10);
        const raw = await callHumanTool('AntigravityBridge', { command: 'read', agentName: target, limit });
        const parsed = unwrapToolPayload(raw);
        return {
            content: [{ type: 'text', text: typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2) }],
            structuredContent: typeof parsed === 'object' && parsed ? parsed : { raw: parsed }
        };
    }

    if (name === 'vcp_onering_sync') {
        const reg = loadRegistry();
        const agent = findAgent(reg, args.agentName);
        const target = String(args.agentName || agent?.name || '').trim();
        if (!target) return { isError: true, content: [{ type: 'text', text: 'No agentName provided or active.' }] };
        const raw = await callHumanTool('AntigravityBridge', {
            command: 'record',
            agentName: target,
            userText: args.userText || '',
            assistantText: args.assistantText || '',
            senderName: args.senderName || reg.defaultUserName || 'User',
            frontendSource: args.frontendSource || 'Antigravity'
        });
        const parsed = unwrapToolPayload(raw);
        return {
            content: [{ type: 'text', text: typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2) }],
            structuredContent: typeof parsed === 'object' && parsed ? parsed : { raw: parsed }
        };
    }

    if (name === 'vcp_projectforge') {
        const reg = loadRegistry();
        const agent = findAgent(reg, args.agentName || null);
        const resolvedMaid = agent?.maid || String(args.agentName || '').trim();
        return invokeProjectForgeV5({
            command: args.command,
            params: args.params || {},
            maid: resolvedMaid,
            transport: args.transport || 'auto',
            secrets: loadSecrets(),
            fetchJson: fetchJsonWithTimeout,
            callHumanTool
        });
    }

    if (name === 'vcp_call_tool') {
        const toolName = String(args.toolName || '').trim();
        if (!toolName) return { isError: true, content: [{ type: 'text', text: 'Missing toolName.' }] };
        const raw = await callHumanTool(toolName, args.arguments || {}, 115000);
        const text = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
        return {
            isError: raw?.status === 'error',
            content: [{ type: 'text', text }]
        };
    }

    if (name === 'vcp_topics') {
        const reg = loadRegistry();
        const agent = findAgent(reg, args.agentName);
        const targetName = String(args.agentName || agent?.name || '').trim();
        if (!targetName && args.action !== 'sync') {
            return { isError: true, content: [{ type: 'text', text: 'No agentName provided or active.' }] };
        }
        const action = args.action;
        const catMap = new Map(DEFAULT_CATEGORIES.map(c => [c.id, c.name]));

        if (action === 'list') {
            const res = await listAgentTopics(targetName, Boolean(args.value));
            const md = res.topics.length
                ? res.topics.map(t => {
                    const pin = t.pinned ? '📌 ' : '';
                    const lock = t.deleteProtected ? ' 🔒' : '';
                    const cat = t.categoryId && catMap.has(t.categoryId) ? ` · ${catMap.get(t.categoryId)}` : '';
                    const arch = t.archived ? ' [已归档]' : '';
                    const noteStr = t.note ? ` — ${t.note}` : '';
                    const ts = String(t.updatedAt || '').slice(0, 16).replace('T', ' ');
                    return `- ${pin}[${t.title}](conversation://${t.id})${lock}${arch}${cat} (${ts})${noteStr}`;
                }).join('\n')
                : `「${targetName}」本地话题库暂无记录。`;
            return { content: [{ type: 'text', text: md }], structuredContent: res };
        }

        if (action === 'sync') {
            const items = Array.isArray(args.items) ? args.items : [];
            if (!items.length) {
                return { isError: true, content: [{ type: 'text', text: 'Missing non-empty items array for action="sync".' }] };
            }
            const synced = [];
            for (const it of items) {
                if (!it?.conversationId) continue;
                const owner = String(it.agentName || targetName || '').trim();
                if (!owner) continue;
                synced.push(upsertTopic({
                    id: it.conversationId,
                    agentName: owner,
                    title: it.title || '新话题',
                    categoryId: it.categoryId,
                    note: it.note,
                    pinned: it.pinned,
                    archived: it.archived,
                    updatedAt: it.updatedAt,
                    leftSynced: typeof it.leftSynced === 'boolean' ? it.leftSynced : true,
                    forceTitle: Boolean(it.title)
                }));
            }
            const res = await listAgentTopics(targetName || synced[0]?.agentName || '', true);
            return {
                content: [{ type: 'text', text: `已同步 ${synced.length} 条话题至本地话题库。` }],
                structuredContent: { syncedCount: synced.length, ...res }
            };
        }

        if (action === 'register') {
            if (!args.conversationId) return { isError: true, content: [{ type: 'text', text: 'Missing conversationId.' }] };
            const saved = upsertTopic({
                id: args.conversationId,
                agentName: targetName,
                title: args.title || '新话题',
                categoryId: args.categoryId || null,
                note: args.note || '',
                deleteProtected: args.deleteProtected,
                leftSynced: Boolean(args.leftSynced),
                forceTitle: Boolean(args.title)
            });
            return {
                content: [{ type: 'text', text: `已登记话题：[${saved.title}](conversation://${saved.id})` }],
                structuredContent: { topic: saved }
            };
        }

        if (action === 'create') {
            const fullTitle = formatAgentTitle(targetName, args.title || '新话题');
            const regNow = loadRegistry();
            regNow.activeAgent = targetName;
            saveRegistry(regNow);
            if (!getConversationServiceAuth().available) {
                return { isError: true, content: [{ type: 'text', text: 'MCP 进程未继承 ConversationService 凭据；请在右侧面板点「+ 新建」或通过内置 conversations 技能创建后再调 register。' }] };
            }
            const created = await callConversationService('CreateConversation', {
                title: fullTitle,
                tags: [agentTopicTag(targetName)]
            });
            const c = created?.conversation;
            if (c?.id) {
                upsertTopic({
                    id: c.id,
                    agentName: targetName,
                    title: fullTitle,
                    categoryId: args.categoryId || null,
                    note: args.note || '',
                    leftSynced: true,
                    forceTitle: true
                });
            }
            return {
                content: [{ type: 'text', text: c ? `已新建话题：[${fullTitle}](conversation://${c.id})` : '已创建话题' }],
                structuredContent: { conversation: c ? formatConversationItem(c) : null }
            };
        }

        if (!args.conversationId) return { isError: true, content: [{ type: 'text', text: 'Missing conversationId.' }] };

        if (action === 'rename' || action === 'update' || action === 'pin' || action === 'archive') {
            const patch = {};
            if (typeof args.title === 'string' && args.title.trim()) patch.title = args.title.trim();
            if (typeof args.categoryId === 'string') patch.categoryId = args.categoryId || null;
            if (typeof args.note === 'string') patch.note = args.note;
            if (typeof args.deleteProtected === 'boolean') patch.deleteProtected = args.deleteProtected;
            if (action === 'pin') patch.pinned = args.value !== false;
            if (action === 'archive') patch.archived = args.value !== false;
            if (typeof args.leftSynced === 'boolean') patch.leftSynced = args.leftSynced;

            const updated = updateTopic(args.conversationId, patch);
            if (getConversationServiceAuth().available) {
                const ann = {};
                if (patch.title) ann.title = updated.title;
                if (typeof patch.pinned === 'boolean') ann.pinned = patch.pinned;
                if (typeof patch.archived === 'boolean') ann.archived = patch.archived;
                if (Object.keys(ann).length) {
                    await callConversationService('UpdateConversation', { conversationId: args.conversationId, annotations: ann }).catch(() => {});
                    updateTopic(args.conversationId, { leftSynced: true });
                }
            }
            return {
                content: [{ type: 'text', text: `已更新话题：[${updated.title}](conversation://${updated.id})` }],
                structuredContent: { topic: updated }
            };
        }

        if (action === 'delete') {
            const del = deleteTopic(args.conversationId, { force: Boolean(args.value) });
            if (getConversationServiceAuth().available) {
                await callConversationService('DeleteConversation', { conversationId: args.conversationId }).catch(() => {});
            }
            return { content: [{ type: 'text', text: del.deleted ? `已从话题库移除 ${args.conversationId}` : `话题 ${args.conversationId} 不存在` }] };
        }
        return { isError: true, content: [{ type: 'text', text: `Unsupported action: ${action}` }] };
    }

    // --- App-only topic handlers ---
    if (name === 'vcp_studio_list_topics') {
        const res = await listAgentTopics(args.agentName, Boolean(args.includeArchived));
        return { content: [{ type: 'text', text: 'ok' }], structuredContent: res };
    }

    if (name === 'vcp_studio_register_topic') {
        const reg = loadRegistry();
        const agent = findAgent(reg, args.agentName);
        const owner = agent ? agent.name : String(args.agentName || '').trim();
        if (!owner || !args.conversationId) {
            return { isError: true, content: [{ type: 'text', text: 'Missing agentName or conversationId.' }] };
        }
        const saved = upsertTopic({
            id: args.conversationId,
            agentName: owner,
            title: args.title || `新话题 ${new Date().toTimeString().slice(0, 5)}`,
            categoryId: args.categoryId || null,
            note: args.note || '',
            leftSynced: false,
            forceTitle: Boolean(args.title)
        });
        const listRes = await listAgentTopics(owner, Boolean(args.includeArchived));
        return {
            content: [{ type: 'text', text: `Registered ${saved.title}` }],
            structuredContent: { created: saved, ...listRes }
        };
    }

    if (name === 'vcp_studio_create_topic') {
        const reg = loadRegistry();
        const agent = findAgent(reg, args.agentName);
        if (!agent) return { isError: true, content: [{ type: 'text', text: `Agent not found: ${args.agentName}` }] };
        reg.activeAgent = agent.name;
        saveRegistry(reg);

        const fullTitle = formatAgentTitle(agent.name, args.title || `新话题 ${new Date().toTimeString().slice(0, 5)}`);
        const created = await callConversationService('CreateConversation', {
            title: fullTitle,
            tags: [agentTopicTag(agent.name)]
        });
        const c = created?.conversation;
        if (c?.id) {
            upsertTopic({
                id: c.id,
                agentName: agent.name,
                title: fullTitle,
                categoryId: args.categoryId || null,
                note: args.note || '',
                leftSynced: true,
                forceTitle: true
            });
        }
        const listRes = await listAgentTopics(agent.name, false);
        return {
            content: [{ type: 'text', text: `Created topic ${fullTitle}` }],
            structuredContent: {
                created: c ? formatConversationItem(c) : null,
                ...listRes
            }
        };
    }

    if (name === 'vcp_studio_update_topic') {
        const patch = {};
        if (typeof args.title === 'string' && args.title.trim()) patch.title = args.title.trim();
        if (typeof args.categoryId === 'string') patch.categoryId = args.categoryId || null;
        if (typeof args.note === 'string') patch.note = args.note;
        if (typeof args.pinned === 'boolean') patch.pinned = args.pinned;
        if (typeof args.archived === 'boolean') patch.archived = args.archived;
        if (typeof args.deleteProtected === 'boolean') patch.deleteProtected = args.deleteProtected;

        const updated = updateTopic(args.conversationId, patch);
        if (getConversationServiceAuth().available) {
            const annotations = {};
            if (patch.title) annotations.title = updated.title;
            if (typeof patch.pinned === 'boolean') annotations.pinned = patch.pinned;
            if (typeof patch.archived === 'boolean') annotations.archived = patch.archived;
            if (Object.keys(annotations).length) {
                try {
                    await callConversationService('UpdateConversation', {
                        conversationId: args.conversationId,
                        annotations
                    });
                    updateTopic(args.conversationId, { leftSynced: true });
                } catch { /* keep local update */ }
            }
        }
        const listRes = await listAgentTopics(args.agentName, Boolean(args.includeArchived));
        return { content: [{ type: 'text', text: 'Updated topic' }], structuredContent: listRes };
    }

    if (name === 'vcp_studio_delete_topic') {
        try {
            deleteTopic(args.conversationId, { force: Boolean(args.force) });
        } catch (err) {
            return { isError: true, content: [{ type: 'text', text: err.message }] };
        }
        if (getConversationServiceAuth().available) {
            await callConversationService('DeleteConversation', { conversationId: args.conversationId }).catch(() => {});
        }
        const listRes = await listAgentTopics(args.agentName, Boolean(args.includeArchived));
        return { content: [{ type: 'text', text: 'Deleted topic' }], structuredContent: listRes };
    }

    // --- App-only handlers ---
    if (name === 'vcp_studio_list_tool_calls') {
        const limit = Math.max(1, Math.min(100, Number(args.limit) || 25));
        const scope = ['all', 'antigravity', 'agent'].includes(args.scope) ? args.scope : 'all';
        const includeOneRing = Boolean(args.includeOneRing);
        const status = ['all', 'success', 'failure', 'running'].includes(args.status) ? args.status : 'all';
        const agentName = String(args.agentName || '').trim();
        const toolName = String(args.toolName || '').trim();
        const search = String(args.search || '').trim();

        const needsLocalFilter = !includeOneRing || scope !== 'all';
        const queryArgs = {
            format: 'json',
            limit: needsLocalFilter ? Math.min(200, Math.max(80, limit * 4)) : limit
        };
        if (status !== 'all') queryArgs.status = status;
        if (toolName) queryArgs.toolName = toolName;
        if (search) queryArgs.search = search;

        try {
            const raw = await callHumanTool('ToolCallRecordQuery', queryArgs, 8000);
            const payload = unwrapToolPayload(raw);
            if (!payload || typeof payload !== 'object' || payload.status === 'error') {
                return {
                    content: [{ type: 'text', text: 'ToolCallRecordQuery error' }],
                    structuredContent: {
                        available: false,
                        total: 0,
                        records: [],
                        error: payload?.error || 'ToolCallRecordQuery returned an error.'
                    }
                };
            }
            const rawRecords = Array.isArray(payload.records) ? payload.records : [];
            const records = filterAndNormalizeRecords(rawRecords, {
                scope,
                agentName,
                includeOneRing,
                status,
                toolName: '', // already filtered server-side if provided
                search: '',   // keep server-side full-text matches even if beyond preview length
                limit
            });
            return {
                content: [{ type: 'text', text: `Loaded ${records.length} tool call records.` }],
                structuredContent: {
                    available: true,
                    total: Number(payload.total) || records.length,
                    fetchedAt: new Date().toISOString(),
                    records,
                    error: null
                }
            };
        } catch (err) {
            return {
                content: [{ type: 'text', text: `ToolCallRecordQuery unavailable: ${err.message}` }],
                structuredContent: {
                    available: false,
                    total: 0,
                    fetchedAt: new Date().toISOString(),
                    records: [],
                    error: err.message
                }
            };
        }
    }

    if (name === 'vcp_studio_get_tool_call_detail') {
        const id = String(args.id || '').trim();
        if (!id) {
            return { isError: true, content: [{ type: 'text', text: 'Missing tool call record id.' }] };
        }
        try {
            const raw = await callHumanTool('ToolCallRecordQuery', {
                id,
                detail: true,
                format: 'json'
            }, 8000);
            const payload = unwrapToolPayload(raw);
            const rec = payload?.record || (Array.isArray(payload?.records) ? payload.records[0] : null);
            if (!rec) {
                return {
                    isError: true,
                    content: [{ type: 'text', text: `未找到调用记录：${id}` }]
                };
            }
            const normalized = normalizeToolCallRecord(rec, { includeDetail: true });
            return {
                content: [{ type: 'text', text: `Loaded detail for ${id}` }],
                structuredContent: { record: normalized }
            };
        } catch (err) {
            return {
                isError: true,
                content: [{ type: 'text', text: `读取调用详情失败：${err.message}` }]
            };
        }
    }

    if (name === 'vcp_studio_get_state') {
        const state = await buildFullState(!args.skipHealth);
        return { content: [{ type: 'text', text: 'ok' }], structuredContent: state };
    }

    if (name === 'vcp_studio_activate_agent') {
        const reg = loadRegistry();
        const target = String(args.agentName || '').trim();
        if (!target) {
            reg.activeAgent = '';
            saveRegistry(reg);
            return {
                content: [{ type: 'text', text: 'Cleared active agent (neutral Antigravity mode)' }],
                structuredContent: {
                    activeAgent: '',
                    agent: null,
                    contextBlock: '',
                    oneRingCount: 0,
                    hasMemo: false,
                    oneRingError: null
                }
            };
        }
        const agent = findAgent(reg, target);
        if (!agent) return { isError: true, content: [{ type: 'text', text: `Agent not found: ${args.agentName}` }] };
        reg.activeAgent = agent.name;
        saveRegistry(reg);

        const personaText = readPersona(agent);
        let oneRingData = null;
        let oneRingError = null;
        if (args.includeOneRing !== false && agent.oneRingEnabled !== false) {
            try {
                const raw = await callHumanTool('AntigravityBridge', {
                    command: 'read',
                    agentName: agent.name,
                    limit: agent.oneRingReadLimit || 8
                }, 5000);
                oneRingData = unwrapToolPayload(raw);
            } catch (e) {
                oneRingError = e.message;
            }
        }
        const contextBlock = buildContextBlock(agent, personaText, oneRingData);
        return {
            content: [{ type: 'text', text: `Activated ${agent.name}` }],
            structuredContent: {
                activeAgent: agent.name,
                agent: { ...agent, avatarDataUri: readAvatarDataUri(agent.avatarPath) },
                contextBlock,
                oneRingCount: Array.isArray(oneRingData?.messages) ? oneRingData.messages.length : 0,
                hasMemo: Boolean(oneRingData?.memo?.summary),
                oneRingError
            }
        };
    }

    if (name === 'vcp_studio_save_agent') {
        const reg = loadRegistry();
        const cleanName = String(args.name || '').trim();
        if (!cleanName) return { isError: true, content: [{ type: 'text', text: 'Agent name is required.' }] };

        const personaFile = `${sanitizeFileSegment(cleanName)}.md`;
        let entry = reg.agents.find(a => a.name === cleanName);
        if (!entry) {
            entry = {
                id: sanitizeFileSegment(cleanName).toLowerCase(),
                name: cleanName,
                title: 'VCP Agent',
                accentColor: '#3b82f6',
                personaFile,
                avatarPath: '',
                maid: cleanName,
                diaries: [],
                oneRingEnabled: true,
                autoOneRingSync: true,
                passiveRecallEnabled: true,
                passiveRecallK: 5,
                autoDiaryEnabled: true,
                oneRingReadLimit: 8,
                defaultK: 5,
                defaultAssociate: true,
                personaRefreshEnabled: true,
                personaRefreshInterval: 1,
                nativeRagBridgeEnabled: true,
                nativeRagIncludeMetaV3: true,
                nativeRagIncludeTdb: true,
                nativeRagIncludeMetaV2: false,
                nativeRagIncludeTimeline: false
            };
            reg.agents.push(entry);
        }
        if (typeof args.title === 'string') entry.title = args.title.trim();
        if (typeof args.accentColor === 'string' && args.accentColor.trim()) entry.accentColor = args.accentColor.trim();
        if (typeof args.maid === 'string' && args.maid.trim()) entry.maid = args.maid.trim();
        if (typeof args.avatarPath === 'string') entry.avatarPath = args.avatarPath.trim();
        if (Array.isArray(args.diaries)) entry.diaries = [...new Set(args.diaries.map(s => String(s || '').trim()).filter(Boolean))];
        if (typeof args.oneRingEnabled === 'boolean') entry.oneRingEnabled = args.oneRingEnabled;
        if (typeof args.autoOneRingSync === 'boolean') entry.autoOneRingSync = args.autoOneRingSync;
        if (typeof args.passiveRecallEnabled === 'boolean') entry.passiveRecallEnabled = args.passiveRecallEnabled;
        if (Number.isSafeInteger(args.passiveRecallK)) entry.passiveRecallK = Math.max(1, Math.min(20, args.passiveRecallK));
        if (typeof args.autoDiaryEnabled === 'boolean') entry.autoDiaryEnabled = args.autoDiaryEnabled;
        if (Number.isSafeInteger(args.oneRingReadLimit)) entry.oneRingReadLimit = Math.max(1, Math.min(30, args.oneRingReadLimit));
        if (Number.isSafeInteger(args.defaultK)) entry.defaultK = Math.max(1, Math.min(50, args.defaultK));
        if (typeof args.defaultAssociate === 'boolean') entry.defaultAssociate = args.defaultAssociate;
        if (Array.isArray(args.coreTags)) {
            entry.coreTags = [...new Set(args.coreTags.map(s => String(s || '').trim()).filter(Boolean))].slice(0, 16);
        }
        if (typeof args.metaThinkingEnabled === 'boolean') entry.metaThinkingEnabled = args.metaThinkingEnabled;
        if (typeof args.metaThinkingPool === 'string') entry.metaThinkingPool = args.metaThinkingPool.trim().slice(0, 200);
        if (typeof args.metaThinkingGroup === 'boolean') entry.metaThinkingGroup = args.metaThinkingGroup;
        if (typeof args.personaRefreshEnabled === 'boolean') entry.personaRefreshEnabled = args.personaRefreshEnabled;
        if (Number.isSafeInteger(args.personaRefreshInterval)) {
            entry.personaRefreshInterval = Math.max(0, Math.min(50, args.personaRefreshInterval));
        }
        if (typeof args.nativeRagBridgeEnabled === 'boolean') entry.nativeRagBridgeEnabled = args.nativeRagBridgeEnabled;
        if (typeof args.nativeRagIncludeMetaV3 === 'boolean') entry.nativeRagIncludeMetaV3 = args.nativeRagIncludeMetaV3;
        if (typeof args.nativeRagIncludeTdb === 'boolean') entry.nativeRagIncludeTdb = args.nativeRagIncludeTdb;
        if (typeof args.nativeRagIncludeMetaV2 === 'boolean') entry.nativeRagIncludeMetaV2 = args.nativeRagIncludeMetaV2;
        if (typeof args.nativeRagIncludeTimeline === 'boolean') entry.nativeRagIncludeTimeline = args.nativeRagIncludeTimeline;
        entry.personaFile = personaFile;

        if (typeof args.personaText === 'string') {
            fs.mkdirSync(AGENTS_DIR, { recursive: true });
            fs.writeFileSync(path.join(AGENTS_DIR, personaFile), args.personaText, 'utf8');
        }
        saveRegistry(reg);
        const state = await buildFullState(false);
        return { content: [{ type: 'text', text: `Saved ${cleanName}` }], structuredContent: state };
    }

    if (name === 'vcp_studio_import_vcp_agent') {
        const secrets = loadSecrets();
        const vcpName = String(args.vcpAgentName || '').trim();
        if (!vcpName) return { isError: true, content: [{ type: 'text', text: 'Missing vcpAgentName.' }] };
        const srcPath = path.join(secrets.vcpToolBoxRoot, 'Agent', `${vcpName}.txt`);
        if (!fs.existsSync(srcPath)) {
            return { isError: true, content: [{ type: 'text', text: `VCP Agent file not found: ${srcPath}` }] };
        }
        const rawText = fs.readFileSync(srcPath, 'utf8');
        const cleaned = cleanVcpPersonaText(vcpName, rawText);
        const personaFile = `${sanitizeFileSegment(vcpName)}.md`;
        fs.mkdirSync(AGENTS_DIR, { recursive: true });
        fs.writeFileSync(path.join(AGENTS_DIR, personaFile), cleaned, 'utf8');

        const candidateAvatar = path.join(secrets.vcpChatRoot, 'AppData', 'avatarimage', `${vcpName}.png`).replace(/\\/g, '/');
        const avatarPath = fs.existsSync(candidateAvatar) ? candidateAvatar : '';
        const allDiaries = new Set(listAvailableDiaries(secrets));
        const defaultDiaries = [vcpName, `${vcpName}的知识`, '公共的知识', '公共的日常'].filter(d => allDiaries.has(d));

        const reg = loadRegistry();
        let entry = reg.agents.find(a => a.name === vcpName);
        if (!entry) {
            entry = {
                id: sanitizeFileSegment(vcpName).toLowerCase(),
                name: vcpName,
                title: 'VCP Agent',
                accentColor: '#6366f1',
                personaFile,
                avatarPath,
                vcpSourceFile: srcPath.replace(/\\/g, '/'),
                maid: vcpName,
                diaries: defaultDiaries,
                oneRingEnabled: true,
                autoOneRingSync: true,
                passiveRecallEnabled: true,
                passiveRecallK: 5,
                autoDiaryEnabled: true,
                oneRingReadLimit: 8,
                defaultK: 5,
                defaultAssociate: true,
                personaRefreshEnabled: true,
                personaRefreshInterval: 1,
                nativeRagBridgeEnabled: true,
                nativeRagIncludeMetaV3: true,
                nativeRagIncludeTdb: true,
                nativeRagIncludeMetaV2: false,
                nativeRagIncludeTimeline: false
            };
            reg.agents.push(entry);
        } else {
            entry.personaFile = personaFile;
            if (avatarPath) entry.avatarPath = avatarPath;
            if (!entry.diaries?.length) entry.diaries = defaultDiaries;
        }
        saveRegistry(reg);
        const state = await buildFullState(false);
        return { content: [{ type: 'text', text: `Imported ${vcpName}` }], structuredContent: state };
    }

    if (name === 'vcp_studio_delete_agent') {
        const reg = loadRegistry();
        const target = String(args.agentName || '').trim();
        reg.agents = reg.agents.filter(a => a.name !== target);
        if (reg.activeAgent === target) {
            reg.activeAgent = reg.agents[0]?.name || '';
        }
        saveRegistry(reg);
        const state = await buildFullState(false);
        return { content: [{ type: 'text', text: `Removed ${target}` }], structuredContent: state };
    }

    if (name === 'vcp_studio_get_onering') {
        const reg = loadRegistry();
        const agent = findAgent(reg, args.agentName);
        const target = String(args.agentName || agent?.name || '').trim();
        if (!target) {
            return {
                content: [{ type: 'text', text: 'no active agent' }],
                structuredContent: { available: false, agentName: '', messages: [], memo: '', error: '请先选择一位 Agent' }
            };
        }
        const limit = Number.isSafeInteger(args.limit) ? Math.max(1, Math.min(20, args.limit)) : 5;
        try {
            const raw = await callHumanTool('AntigravityBridge', { command: 'read', agentName: target, limit }, 6000);
            const parsed = unwrapToolPayload(raw);
            const rawMsgs = Array.isArray(parsed?.messages)
                ? parsed.messages
                : (Array.isArray(parsed?.entries) ? parsed.entries : []);
            const messages = rawMsgs.slice(-limit).reverse().map(m => ({
                id: String(m?.id || m?.messageId || ''),
                role: String(m?.role || ''),
                sender: String(m?.senderName || m?.sender || m?.role || ''),
                source: String(m?.frontendSource || m?.source || 'VCP'),
                timestamp: String(m?.timestamp || m?.createdAt || ''),
                content: String(m?.content || m?.text || '').replace(/\s+/g, ' ').trim().slice(0, 180)
            }));
            const rawMemo = parsed?.memo ?? parsed?.summary ?? '';
            const memoText = typeof rawMemo === 'string'
                ? rawMemo
                : (rawMemo && typeof rawMemo === 'object'
                    ? String(rawMemo.content || rawMemo.text || rawMemo.summary || rawMemo.memo || '')
                    : '');
            const memo = memoText.replace(/\s+/g, ' ').trim().slice(0, 220);
            return {
                content: [{ type: 'text', text: `OneRing: ${messages.length} entries` }],
                structuredContent: {
                    available: true,
                    agentName: target,
                    count: messages.length,
                    memo,
                    messages,
                    fetchedAt: new Date().toISOString()
                }
            };
        } catch (err) {
            return {
                content: [{ type: 'text', text: 'OneRing unavailable' }],
                structuredContent: {
                    available: false,
                    agentName: target,
                    messages: [],
                    memo: '',
                    error: err?.message || 'OneRing 未连通'
                }
            };
        }
    }

    if (name === 'vcp_studio_get_agentsoul') {
        const reg = loadRegistry();
        const agent = findAgent(reg, args.agentName);
        const target = String(args.agentName || agent?.name || '').trim();
        if (!target) {
            return {
                content: [{ type: 'text', text: 'no active agent' }],
                structuredContent: { available: false, agentName: '', error: '请先选择一位 Agent' }
            };
        }
        const secrets = loadSecrets();
        const data = await fetchAgentSoulStatus(target, secrets);
        return {
            content: [{ type: 'text', text: data.available ? `AgentSoul ready for ${target}` : (data.error || 'AgentSoul unavailable') }],
            structuredContent: data
        };
    }

    return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
}

function send(msg) {
    process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const { id, method, params } = msg;
    if (id === undefined || id === null) return;

    try {
        if (method === 'initialize') {
            return send({
                jsonrpc: '2.0',
                id,
                result: {
                    protocolVersion: PROTOCOL_VERSION,
                    capabilities: { tools: {}, resources: {} },
                    serverInfo: SERVER_INFO
                }
            });
        }
        if (method === 'ping') {
            return send({ jsonrpc: '2.0', id, result: {} });
        }
        if (method === 'resources/list') {
            return send({
                jsonrpc: '2.0',
                id,
                result: {
                    resources: [{
                        uri: APP_URI,
                        name: 'VCP Agents Studio',
                        description: 'Interactive side-pane VCP Agent switcher & configuration console.',
                        mimeType: 'text/html;profile=mcp-app',
                        _meta: { ui: { prefersBorder: false } }
                    }]
                }
            });
        }
        if (method === 'resources/read') {
            if (params?.uri !== APP_URI) {
                return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource: ${params?.uri}` } });
            }
            const html = fs.existsSync(APP_HTML_PATH)
                ? fs.readFileSync(APP_HTML_PATH, 'utf8')
                : '<!doctype html><html><body><p>VCP Agents Studio UI not built yet.</p></body></html>';
            return send({
                jsonrpc: '2.0',
                id,
                result: {
                    contents: [{
                        uri: APP_URI,
                        mimeType: 'text/html;profile=mcp-app',
                        text: html,
                        _meta: { ui: { prefersBorder: false } }
                    }]
                }
            });
        }
        if (method === 'tools/list') {
            return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        }
        if (method === 'tools/call') {
            try {
                const result = await handleToolCall(params?.name, params?.arguments || {});
                return send({ jsonrpc: '2.0', id, result });
            } catch (toolErr) {
                return send({
                    jsonrpc: '2.0',
                    id,
                    result: { isError: true, content: [{ type: 'text', text: toolErr?.message || 'Tool execution error' }] }
                });
            }
        }
        return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (err) {
        return send({ jsonrpc: '2.0', id, error: { code: -32603, message: err?.message || 'Internal server error' } });
    }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { return; }
    void handleMessage(parsed);
});
