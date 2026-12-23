#!/usr/bin/env node
'use strict';

/**
 * PreInvocation hook for vcp-agent-studio:
 *   1. Passive RiverMemo memory recall (POST /v1/memory/search, aligned with VCP official
 *      k=5 / maxChars=6000 / history=6 / 30s cooldown, multi-agent isolated).
 *   2. Mid-session OneRing cross-client incremental patch (mirrors VCP native timeInsertMiddle):
 *      concurrently checks local AntigravityBridge for new messages from other frontends
 *      (e.g. Vchat / WeCom) since lastSeenOneRingId and injects only the delta (0 chars if none).
 *
 * Always non-blocking: every failure path prints `{}` and exits 0.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isOpeningTemplateText } = require('./topic-store');
const {
    sha256Short,
    clampText,
    extractUserRequestText,
    isTrivialShortInput,
    isSubagentSession,
    readConversationTail,
    detectTranscriptCompaction,
    resolveConversationAgent,
    loadSessionState,
    saveSessionState,
    inCooldown,
    markFailure,
    clearFailure
} = require('./transcript-parser');

const PLUGIN_ROOT = process.env.PLUGIN_ROOT || process.env.VCP_STUDIO_PLUGIN_ROOT || path.resolve(__dirname, '..');
const REGISTRY_PATH = path.join(PLUGIN_ROOT, 'agents', 'registry.json');
const SECRETS_PATH = process.env.VCP_STUDIO_SECRETS || path.join(os.homedir(), '.vcp', 'vcp-studio-secrets.json');

const DEFAULT_K = 5;
const DEFAULT_MAX_CHARS = 6000;
const DEFAULT_NATIVE_RAG_MAX_CHARS = 9000;
const DEFAULT_NATIVE_RAG_TIMEOUT_MS = 9000;
const DEFAULT_HISTORY_MESSAGES = 6;
const DEFAULT_MESSAGE_CHARS = 2000;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_COOLDOWN_MS = 30000;
const RECENT_INJECT_WINDOW_TURNS = 5;
const DEFAULT_PERSONA_REFRESH_INTERVAL = 1;
const AGENTS_DIR = path.join(PLUGIN_ROOT, 'agents');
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

function readAgentSoulConfig(envPath) {
    const map = {};
    try {
        if (fs.existsSync(envPath)) {
            for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
                const line = raw.trim();
                if (!line || line.startsWith('#')) continue;
                const idx = line.indexOf('=');
                if (idx === -1) continue;
                map[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
            }
        }
    } catch {
        // Ignore unreadable config.env
    }
    const toNum = (val, fb) => {
        if (val === undefined || val === null || String(val).trim() === '') return fb;
        const n = Number(val);
        return Number.isFinite(n) ? n : fb;
    };
    const enabledAgents = String(map.AGENTSOUL_ENABLED_AGENTS || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    return {
        enabledAgents,
        budget: Math.max(100, Math.min(4096, Math.round(toNum(map.AGENTSOUL_CONTEXT_BUDGET, 1100)))),
        mentionCooldownHours: Math.max(0, toNum(map.AGENTSOUL_MENTION_COOLDOWN_HOURS, 4)),
        driftInterval: Math.max(0, Math.round(toNum(map.AGENTSOUL_DRIFT_CHECK_TURNS, 20))),
        reflectNudgeTurns: Math.max(0, Math.round(toNum(map.AGENTSOUL_REFLECT_NUDGE_TURNS, 8)))
    };
}

/**
 * Dual-end sync: read & render live AgentSoulV8 state directly from the shared SQLite file
 * with full VCPChat parity (stale diary conflict hints, keyword relevance scoring,
 * thread mention cooldown, drift/nudge accounting, paused notice, and vcp_agentsoul tool hint).
 * Strictly non-blocking: always returns '' on any missing path/ABI/error and always closes DB handle.
 */
function fetchAgentSoulV8Context({ agent, prompt, recalledText = '', secrets = {}, soulRoot = '' }) {
    if (!agent?.name) return '';
    const resolvedRoot = soulRoot || resolveAgentSoulRoot(secrets);
    if (!resolvedRoot) return '';
    const dbPath = path.join(resolvedRoot, 'data', 'agentsoul.sqlite');
    if (!fs.existsSync(path.join(resolvedRoot, 'store', 'db.js'))) return '';
    if (!fs.existsSync(dbPath)) return '';

    const cfg = readAgentSoulConfig(path.join(resolvedRoot, 'config.env'));
    if (cfg.enabledAgents.length > 0 && !cfg.enabledAgents.includes(agent.name)) return '';

    let store = null;
    try {
        const { openSoulDb } = require(path.join(resolvedRoot, 'store', 'db.js'));
        const { detectScene, renderSoulContext } = require(path.join(resolvedRoot, 'core', 'context.js'));
        let bridge = null;
        const bridgePath = path.join(resolvedRoot, 'services', 'memory-bridge.js');
        if (fs.existsSync(bridgePath)) {
            try {
                const { createMemoryBridge } = require(bridgePath);
                bridge = createMemoryBridge(null);
            } catch {
                bridge = null;
            }
        }

        const now = Date.now();
        store = openSoulDb(dbPath, { clock: () => now });

        const meta = store.ensureMeta(agent.name, now);
        const scene = detectScene(prompt || '');
        const paused = meta.paused === 1;

        if (paused) {
            const renderedPaused = renderSoulContext({
                scene,
                paused: true,
                now,
                budget: cfg.budget,
                includeToolHint: false
            });
            if (!renderedPaused.text) return '';
            store.logInjection({
                agentId: agent.name,
                conversationId: 'antigravity',
                scene,
                charCount: Array.from(renderedPaused.text).length,
                affectCount: 0,
                threadCount: 0,
                factCount: 0,
                pillCount: 0,
                conflictCount: 0,
                previewText: renderedPaused.text,
                now
            });
            return `[vcp-agentsoul · ${agent.name} · VCP双端同步]\n${renderedPaused.text}`;
        }

        const pills = store.listPendingPills(agent.name);
        const affects = store.listAffects(agent.name, { includeResolved: true });
        const cooldownMs = cfg.mentionCooldownHours * 3600000;
        const threads = store.listThreads(agent.name, {
            statuses: ['open'],
            now,
            respectCooldown: cooldownMs > 0,
            cooldownMs
        });
        const milestones = store.getUpcomingMilestones(agent.name, now);
        const familyPulse = store.listFamilyPulse(agent.name, now, 2);
        const facts = store.getActiveFactsForScene(agent.name, scene, now);
        const inactiveFacts = store.listInactiveFacts(agent.name);
        const closedThreads = store.listThreads(agent.name, {
            statuses: ['resolved', 'no_follow_up'],
            now
        });
        const staleConflicts = (bridge && recalledText)
            ? bridge.detectStaleDiaryConflicts(recalledText, inactiveFacts, closedThreads)
            : [];
        const experiences = store.listExperiences(agent.name, { statuses: ['active', 'trial'] });
        const interests = store.listInterests(agent.name, { statuses: ['active'] });

        const needDriftCheck = cfg.driftInterval > 0
            && (meta.turn_count + 1 - (meta.last_drift_check_turn || 0) >= cfg.driftInterval);
        const lastWriteOrNudge = Math.max(meta.last_soul_write_turn || 0, meta.last_nudge_turn || 0);
        const needReflectNudge = cfg.reflectNudgeTurns > 0
            && (meta.turn_count + 1 - lastWriteOrNudge >= cfg.reflectNudgeTurns);

        const rendered = renderSoulContext({
            scene,
            pills,
            affects,
            threads,
            milestones,
            familyPulse,
            facts,
            staleConflicts,
            experiences,
            interests,
            needDriftCheck,
            needReflectNudge,
            paused: false,
            now,
            budget: cfg.budget,
            queryText: prompt || '',
            scoreItems: bridge ? bridge.scoreItemsForTurn : null,
            includeToolHint: false
        });

        store.recordUserTurn(agent.name, now, rendered.driftShown ? cfg.driftInterval : 0);
        if (rendered.nudgeShown) {
            store.markNudgeShown(agent.name, now);
        }
        if (rendered.consumedPillIds.length > 0) {
            store.consumePills(agent.name, rendered.consumedPillIds, now);
        }
        if (rendered.mentionedThreadIds.length > 0) {
            store.recordThreadMentions(rendered.mentionedThreadIds, now);
        }
        store.logInjection({
            agentId: agent.name,
            conversationId: 'antigravity',
            scene,
            charCount: Array.from(rendered.text).length,
            affectCount: rendered.affectCount,
            threadCount: rendered.mentionedThreadIds.length,
            factCount: rendered.renderedFactCount ?? facts.length,
            pillCount: rendered.consumedPillIds.length,
            conflictCount: staleConflicts.length,
            previewText: rendered.text,
            now
        });

        const toolHint = `（状态留痕：若本轮出现明显心境变化、新增/了结惦记事项或获知对方新偏好，可顺手调用 vcp_agentsoul(agentName="${agent.name}", command="affect|thread|remember|pill|experience|interest", ...) 实时记录。）`;
        return `[vcp-agentsoul · ${agent.name} · VCP双端同步]\n${rendered.text}\n${toolHint}`;
    } catch {
        return '';
    } finally {
        try {
            store?.close?.();
        } catch {
            // Ignore close errors
        }
    }
}

function buildPersonaRefreshBlock({ agent, defaultUserName, transcriptPath, sessionState }) {
    const compactionHash = detectTranscriptCompaction(transcriptPath);
    const prevCompactionHash = String(sessionState.lastCompactionHash || '');
    const compactionTriggered = Boolean(compactionHash && compactionHash !== prevCompactionHash);
    const nextCompactionHash = compactionHash || prevCompactionHash;

    if (agent.personaRefreshEnabled === false) {
        return {
            text: '',
            personaInjectedAtStart: false,
            personaTurnsSinceInject: 0,
            lastCompactionHash: nextCompactionHash
        };
    }

    const personaFile = agent.personaFile
        ? path.basename(agent.personaFile)
        : `${agent.name}.md`;
    const personaPath = path.join(AGENTS_DIR, personaFile);
    let personaText = '';
    try {
        if (fs.existsSync(personaPath)) {
            personaText = fs.readFileSync(personaPath, 'utf8').trim();
        }
    } catch {
        personaText = '';
    }
    if (!personaText) {
        return {
            text: '',
            personaInjectedAtStart: false,
            personaTurnsSinceInject: 0,
            lastCompactionHash: nextCompactionHash
        };
    }

    // Skip redundant turn-1 injection right after SessionStart unless compaction already occurred
    if (!compactionTriggered && sessionState.personaInjectedAtStart === true) {
        return {
            text: '',
            personaInjectedAtStart: false,
            personaTurnsSinceInject: 0,
            lastCompactionHash: nextCompactionHash
        };
    }

    const interval = Number.isSafeInteger(agent.personaRefreshInterval)
        ? Math.max(0, Math.min(50, agent.personaRefreshInterval))
        : DEFAULT_PERSONA_REFRESH_INTERVAL;
    const turnsSince = (Number.isSafeInteger(sessionState.personaTurnsSinceInject)
        ? sessionState.personaTurnsSinceInject
        : 0) + 1;

    const shouldInject = compactionTriggered || (interval > 0 && turnsSince >= interval);
    if (!shouldInject) {
        return {
            text: '',
            personaInjectedAtStart: false,
            personaTurnsSinceInject: turnsSince,
            lastCompactionHash: nextCompactionHash
        };
    }

    const reason = compactionTriggered
        ? '检测到上下文压缩，已立即恢复完整人设'
        : (interval === 1 ? '每轮人设锚定' : `每 ${interval} 轮周期锚定`);
    const userName = defaultUserName || 'User';
    const text = [
        `[VCP_AGENT_PERSONA_REFRESH · ${agent.name}]（${reason}）`,
        `【身份锚定】在本对话中你始终是「${agent.name}」（称用户为「${userName}」），请严格保持下方人设的语气、性格与系统铁律，绝不向默认助手漂移；调用 VCP 业务工具时务必显式传入 agentName="${agent.name}"。`,
        `--- 人设原文（agents/${personaFile}） ---`,
        personaText
    ].join('\n');

    return {
        text,
        personaInjectedAtStart: false,
        personaTurnsSinceInject: 0,
        lastCompactionHash: nextCompactionHash
    };
}

function silent() {
    process.stdout.write('{}\n');
    process.exit(0);
}

function readJsonSafe(filePath, fallback = null) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
        return fallback;
    }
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

function readStdin(timeoutMs = 500) {
    return new Promise(resolve => {
        if (process.stdin.isTTY) return resolve('');
        let buf = '';
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(buf); } };
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', c => { buf += c; });
        process.stdin.on('end', finish);
        process.stdin.on('error', finish);
        setTimeout(finish, timeoutMs).unref();
    });
}

function formatRecall(agentName, result, maxChars, skipKeys) {
    const lines = [];
    const injectedKeys = [];
    const push = line => {
        const used = lines.join('\n').length + (lines.length ? 1 : 0);
        const budget = maxChars - used;
        if (budget <= 20) return false;
        if (line.length <= budget) {
            lines.push(line);
            return true;
        }
        lines.push(line.slice(0, budget - 1) + '…');
        return false;
    };

    const direct = Array.isArray(result?.direct) ? result.direct : [];
    const associated = Array.isArray(result?.associated) ? result.associated : [];

    const filteredDirect = direct.filter(hit => {
        const key = `${hit.diary || ''}|${hit.file || ''}`;
        return hit.text && !skipKeys.has(key);
    });
    const filteredAssoc = associated.filter(hit => {
        const key = `${hit.diary || ''}|${hit.file || ''}`;
        return hit.text && !skipKeys.has(key);
    });

    const metaFormula = typeof result?.metaFormula === 'string' ? result.metaFormula.trim() : '';

    if (!filteredDirect.length && !filteredAssoc.length && !metaFormula) {
        return { text: '', injectedKeys: [] };
    }

    push(`[vcp-memory-recall · ${agentName}] 以下为自动被动召回的相关长期日记片段（仅供参考，与当前话题无关可忽略；引用过往结论请以实文为准）：`);

    for (const hit of filteredDirect) {
        const body = clampText(hit.text, 1200);
        if (!body) continue;
        const key = `${hit.diary || ''}|${hit.file || ''}`;
        injectedKeys.push(key);
        const ok = push(`#${hit.rank}|${hit.diary}|${hit.file} (score ${Number(hit.score || 0).toFixed(3)})\n${body}`);
        if (!ok) break;
    }

    for (const hit of filteredAssoc) {
        const body = clampText(hit.text, 900);
        if (!body) continue;
        const key = `${hit.diary || ''}|${hit.file || ''}`;
        injectedKeys.push(key);
        const ok = push(`#A${hit.rank}|${hit.diary}|${hit.file} (association x${hit.seedCount || 1})\n${body}`);
        if (!ok) break;
    }

    if (metaFormula) {
        push(`[meta]\n${metaFormula}`);
    }

    return { text: lines.join('\n'), injectedKeys };
}

async function fetchOneRingDelta({ agent, secrets, lastSeenId, defaultUserName }) {
    if (agent.oneRingEnabled === false) return { text: '', nextSeenId: lastSeenId };
    const humanToolUrl = String(secrets.humanToolUrl || 'http://127.0.0.1:6007').replace(/\/+$/, '');
    const humanToolToken = String(secrets.humanToolToken || '').trim();
    if (!humanToolUrl || !humanToolToken || !isEndpointAllowed(humanToolUrl)) {
        return { text: '', nextSeenId: lastSeenId };
    }

    const cooldownScope = `onering-read:${humanToolUrl}`;
    if (inCooldown(cooldownScope, DEFAULT_COOLDOWN_MS)) {
        return { text: '', nextSeenId: lastSeenId };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1800);
    try {
        const res = await fetch(`${humanToolUrl}/v1/human/tool`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${humanToolToken}`
            },
            body: JSON.stringify({
                name: 'AntigravityBridge',
                arguments: { command: 'read', agentName: agent.name, limit: 8 }
            }),
            redirect: 'error',
            signal: controller.signal
        });
        if (!res.ok) {
            markFailure(cooldownScope);
            return { text: '', nextSeenId: lastSeenId };
        }
        clearFailure(cooldownScope);
        const raw = await res.json();
        const data = (raw && typeof raw.result === 'string') ? JSON.parse(raw.result) : raw;
        const msgs = Array.isArray(data?.messages) ? data.messages : [];
        if (!msgs.length) return { text: '', nextSeenId: lastSeenId };

        const maxId = msgs.reduce((m, row) => {
            const id = Number(row?.id);
            return Number.isSafeInteger(id) && id > m ? id : m;
        }, lastSeenId);

        // First-time baseline initialization on pre-existing chats: record watermark without dumping old history
        if (lastSeenId <= 0) {
            return { text: '', nextSeenId: maxId };
        }

        const externalNew = msgs.filter(m => {
            const id = Number(m?.id);
            const src = String(m?.frontendSource || '').trim().toLowerCase();
            return Number.isSafeInteger(id) && id > lastSeenId && src !== 'antigravity';
        });

        if (!externalNew.length) {
            return { text: '', nextSeenId: maxId };
        }

        const lines = [`[OneRing 跨端增量 · ${agent.name}] 期间你在其他端（VCPChat/企微等）的新动态：`];
        for (const m of externalNew) {
            const who = m.senderName || (m.role === 'assistant' ? agent.name : (defaultUserName || 'User'));
            const src = m.frontendSource ? `@${m.frontendSource}` : '';
            const snippet = clampText(m.content, 260);
            if (snippet) lines.push(`- [${m.timestamp || ''}] ${who}${src}: ${snippet}`);
        }
        return {
            text: lines.length > 1 ? lines.join('\n') : '',
            nextSeenId: maxId
        };
    } catch {
        markFailure(cooldownScope);
        return { text: '', nextSeenId: lastSeenId };
    } finally {
        clearTimeout(timer);
    }
}

async function fetchNativeRagBridge({ agent, prompt, history, secrets, maxChars }) {
    const humanToolUrl = String(secrets.humanToolUrl || 'http://127.0.0.1:6007').replace(/\/+$/, '');
    const humanToolToken = String(secrets.humanToolToken || '').trim();
    if (!humanToolUrl || !humanToolToken || !isEndpointAllowed(humanToolUrl)) {
        return { ok: false };
    }

    const cooldownScope = `native-rag:${humanToolUrl}`;
    if (inCooldown(cooldownScope, DEFAULT_COOLDOWN_MS)) {
        return { ok: false };
    }

    const conversation = history.length
        ? [...history, { role: 'user', content: prompt }]
        : [{ role: 'user', content: prompt }];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_NATIVE_RAG_TIMEOUT_MS);
    try {
        const res = await fetch(`${humanToolUrl}/v1/human/tool`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${humanToolToken}`
            },
            body: JSON.stringify({
                name: 'AntigravityBridge',
                arguments: {
                    command: 'recall',
                    agentName: agent.name,
                    query: prompt,
                    conversation,
                    includeMetaV3: agent.nativeRagIncludeMetaV3 !== false,
                    includeTdb: agent.nativeRagIncludeTdb !== false,
                    includeMetaV2: agent.nativeRagIncludeMetaV2 === true,
                    includeTimeline: agent.nativeRagIncludeTimeline === true,
                    maxChars
                }
            }),
            redirect: 'error',
            signal: controller.signal
        });
        if (!res.ok) {
            markFailure(cooldownScope);
            return { ok: false };
        }
        const raw = await res.json();
        if (raw?.status === 'error') {
            markFailure(cooldownScope);
            return { ok: false };
        }
        const data = (raw && typeof raw.result === 'string') ? JSON.parse(raw.result) : raw;
        if (!data || data.source !== 'vcp-native-rag') {
            return { ok: false };
        }
        clearFailure(cooldownScope);

        const expandedText = String(data.expandedText || '').trim();
        const metaFormula = typeof data.metaFormula === 'string' ? data.metaFormula.trim() : '';
        if (!expandedText && !metaFormula) {
            return { ok: true, text: '', injectedKeys: [] };
        }

        const blocks = [
            `[vcp-memory-recall · ${agent.name} · VCP原生管线] 以下按 Agent/${agent.name}.txt 原生配置（::Time/::Group/::RiverMemo/::Rerank+/::Truncate 与 EPA 动态 K）自动召回：`
        ];
        if (expandedText) blocks.push(expandedText);
        if (metaFormula && (!expandedText || !expandedText.includes(metaFormula))) {
            blocks.push(`[meta]\n${metaFormula}`);
        }
        return { ok: true, text: blocks.join('\n'), injectedKeys: [] };
    } catch {
        markFailure(cooldownScope);
        return { ok: false };
    } finally {
        clearTimeout(timer);
    }
}

async function fetchMemoryRecall({ agent, prompt, transcriptPath, secrets, sessionState }) {
    if (agent.passiveRecallEnabled === false) return { text: '', injectedKeys: [] };
    if (isTrivialShortInput(prompt)) return { text: '', injectedKeys: [] };

    const history = readConversationTail(transcriptPath, DEFAULT_HISTORY_MESSAGES, DEFAULT_MESSAGE_CHARS);
    while (history.length && history[history.length - 1].role === 'user'
        && history[history.length - 1].content.trim() === clampText(prompt, DEFAULT_MESSAGE_CHARS)) {
        history.pop();
    }

    // Primary path: VCP native RAG bridge via AntigravityBridge.recall (100% aligned with VChat Agent.txt)
    if (agent.nativeRagBridgeEnabled !== false) {
        const nativeMaxChars = Number.isSafeInteger(agent.passiveRecallMaxChars)
            ? Math.max(1000, Math.min(16000, agent.passiveRecallMaxChars))
            : DEFAULT_NATIVE_RAG_MAX_CHARS;
        const nativeRes = await fetchNativeRagBridge({
            agent,
            prompt,
            history,
            secrets,
            maxChars: nativeMaxChars
        });
        if (nativeRes.ok) {
            return { text: nativeRes.text, injectedKeys: nativeRes.injectedKeys };
        }
    }

    const diaries = Array.isArray(agent.diaries) ? [...new Set(agent.diaries.filter(Boolean))] : [];
    if (!diaries.length) return { text: '', injectedKeys: [] };

    const vcpUrl = String(secrets.vcpUrl || 'http://127.0.0.1:6005').replace(/\/+$/, '');
    const memoryToken = String(secrets.memoryToken || '').trim();
    if (!vcpUrl || !memoryToken || !isEndpointAllowed(vcpUrl)) return { text: '', injectedKeys: [] };

    const cooldownScope = `memory:${vcpUrl}`;
    const cooldownMs = Number.isSafeInteger(Number(process.env.VCP_MEMORY_COOLDOWN_MS))
        ? Number(process.env.VCP_MEMORY_COOLDOWN_MS)
        : DEFAULT_COOLDOWN_MS;
    if (inCooldown(cooldownScope, cooldownMs)) {
        return { text: '', injectedKeys: [] };
    }

    const kRaw = Number.isSafeInteger(agent.passiveRecallK)
        ? agent.passiveRecallK
        : (Number.isSafeInteger(agent.defaultK) ? agent.defaultK : DEFAULT_K);
    const k = Math.max(1, Math.min(20, kRaw));
    const maxChars = Number.isSafeInteger(agent.passiveRecallMaxChars)
        ? Math.max(1000, Math.min(9500, agent.passiveRecallMaxChars))
        : DEFAULT_MAX_CHARS;

    const body = {
        query: prompt,
        diaries,
        k,
        associate: Boolean(agent.defaultAssociate)
    };
    const coreTags = Array.isArray(agent.coreTags)
        ? [...new Set(agent.coreTags.map(s => String(s || '').trim()).filter(Boolean))].slice(0, 16)
        : [];
    if (coreTags.length) {
        body.coreTags = coreTags;
    }
    if (agent.metaThinkingEnabled === true) {
        const mt = {};
        if (typeof agent.metaThinkingPool === 'string' && agent.metaThinkingPool.trim()) {
            mt.pool = agent.metaThinkingPool.trim().slice(0, 200);
        }
        if (agent.metaThinkingGroup === true) {
            mt.group = true;
        }
        body.metaThinking = Object.keys(mt).length ? mt : true;
    }
    if (history.length) {
        body.conversation = [...history, { role: 'user', content: prompt }];
    }

    const timeoutMs = Number.isSafeInteger(Number(process.env.VCP_MEMORY_TIMEOUT_MS))
        ? Math.max(500, Math.min(6000, Number(process.env.VCP_MEMORY_TIMEOUT_MS)))
        : DEFAULT_TIMEOUT_MS;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const postSearch = async payload => fetch(`${vcpUrl}/v1/memory/search`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${memoryToken}`
        },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: controller.signal
    });
    try {
        let res = await postSearch(body);
        if (res.status === 403 && body.metaThinking !== undefined) {
            const fallbackBody = { ...body };
            delete fallbackBody.metaThinking;
            res = await postSearch(fallbackBody);
        }
        if (!res.ok) {
            markFailure(cooldownScope);
            return { text: '', injectedKeys: [] };
        }
        const data = await res.json();
        clearFailure(cooldownScope);

        const recentEntries = Array.isArray(sessionState.recentInjected) ? sessionState.recentInjected : [];
        const skipKeys = new Set();
        for (const turn of recentEntries.slice(-RECENT_INJECT_WINDOW_TURNS)) {
            if (Array.isArray(turn?.keys)) {
                for (const key of turn.keys) skipKeys.add(key);
            }
        }
        return formatRecall(agent.name, data, maxChars, skipKeys);
    } catch {
        markFailure(cooldownScope);
        return { text: '', injectedKeys: [] };
    } finally {
        clearTimeout(timer);
    }
}

async function main() {
    const watchdog = setTimeout(() => silent(), 11000);
    watchdog.unref();

    let hookInput = {};
    try {
        const raw = await readStdin(400);
        if (raw.trim()) hookInput = JSON.parse(raw);
    } catch {
        return silent();
    }

    const convId = String(hookInput.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
    const transcriptPath = String(hookInput.transcriptPath || '').trim();
    const rawLastInput = String(hookInput.lastUserInput || '').trim();
    if (!convId || !rawLastInput) return silent();
    if (isSubagentSession({ hookInput, transcriptPath, isSessionStart: false })) return silent();

    const reg = readJsonSafe(REGISTRY_PATH, null);
    if (!reg || !Array.isArray(reg.agents)) return silent();

    const agent = resolveConversationAgent({
        conversationId: convId,
        lastUserInput: rawLastInput,
        transcriptPath,
        registry: reg
    });
    if (!agent) return silent();

    const prompt = extractUserRequestText(rawLastInput);
    if (!prompt || prompt.startsWith('/') || isOpeningTemplateText(prompt)) {
        return silent();
    }

    const inputHash = sha256Short(`${agent.name}::${prompt}`);
    const sessionState = loadSessionState(convId);
    if (sessionState.lastRecalledInputHash === inputHash) {
        return silent();
    }

    const secrets = readJsonSafe(SECRETS_PATH, {}) || {};
    const defaultUserName = reg.defaultUserName || 'User';

    // Persona anti-drift refresh directly reuses agents/<agent>.md (never skipped on short prompts)
    const personaRes = buildPersonaRefreshBlock({
        agent,
        defaultUserName,
        transcriptPath,
        sessionState
    });

    // Run RiverMemo recall, OneRing delta check, and AgentSoulV8 dual-end sync concurrently
    const [memRes, oneRingRes] = await Promise.all([
        fetchMemoryRecall({ agent, prompt, transcriptPath, secrets, sessionState }),
        fetchOneRingDelta({
            agent,
            secrets,
            lastSeenId: sessionState.lastSeenOneRingId,
            defaultUserName
        })
    ]);
    const recalledText = [oneRingRes.text, memRes.text].filter(Boolean).join('\n\n');
    const soulText = fetchAgentSoulV8Context({ agent, prompt, recalledText, secrets });

    const recentEntries = Array.isArray(sessionState.recentInjected) ? sessionState.recentInjected : [];
    const nextRecent = memRes.injectedKeys.length
        ? [...recentEntries.slice(-(RECENT_INJECT_WINDOW_TURNS - 1)), { at: Date.now(), keys: memRes.injectedKeys }]
        : recentEntries.slice(-RECENT_INJECT_WINDOW_TURNS);

    saveSessionState(convId, {
        ...sessionState,
        lastRecalledInputHash: inputHash,
        recentInjected: nextRecent,
        lastSeenOneRingId: Math.max(sessionState.lastSeenOneRingId || 0, oneRingRes.nextSeenId || 0),
        personaInjectedAtStart: personaRes.personaInjectedAtStart,
        personaTurnsSinceInject: personaRes.personaTurnsSinceInject,
        lastCompactionHash: personaRes.lastCompactionHash
    });

    const parts = [personaRes.text, soulText, oneRingRes.text, memRes.text].filter(Boolean);
    if (!parts.length) return silent();

    process.stdout.write(JSON.stringify({
        injectSteps: [{ systemMessage: { systemMessage: parts.join('\n\n') } }]
    }) + '\n');
}

main().catch(() => silent());
