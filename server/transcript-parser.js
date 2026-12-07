'use strict';

/**
 * Shared transcript parser, conversation-to-agent ownership resolver,
 * OneRing text condenser, and atomic per-session hook state/cooldown store.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { isOpeningTemplateText, getTopicById } = require('./topic-store');

function sha256Short(text) {
    return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 24);
}

function clampText(text, limit) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    if (clean.length <= limit) return clean;
    return clean.slice(0, Math.max(0, limit - 1)) + '…';
}

function extractAgentTag(text) {
    const m = String(text || '').match(/\[VCP_AGENT_ACTIVE:\s*([^\]]+)\]/);
    return m ? m[1].trim() : '';
}

function extractUserRequestText(rawContent) {
    let text = String(rawContent || '');
    if (!text.trim()) return '';

    const reqMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
    if (reqMatch) {
        text = reqMatch[1];
    } else {
        text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '');
    }

    text = text.replace(/^\s*Attached context:[^\r\n]*\r?\n?/i, '').trim();

    if (/\[VCP_AGENT_ACTIVE:/.test(text)) {
        const sepIdx = text.lastIndexOf('\n---\n');
        if (sepIdx >= 0) {
            text = text.slice(sepIdx + 5).trim();
        } else {
            return '';
        }
    }

    return text.replace(/\r\n?/g, '\n').trim();
}

function isTrivialShortInput(text) {
    const clean = String(text || '').replace(/[\s~～!！?？。.,，、…]+/g, '').trim();
    if (!clean) return true;
    if (clean.length < 4) return true;
    if (/^(ok|okay|yes|no|好的|收到|明白|谢谢|嗯嗯|行吧|可以|没问题|晚安)$/i.test(clean)) return true;
    return false;
}

function summarizeForOneRing(text, maxChars = 600) {
    let s = String(text || '').replace(/\r\n?/g, '\n').trim();
    if (!s) return '';
    // Collapse fenced code blocks so raw code/diffs never bloat OneRing
    s = s.replace(/```[\s\S]*?```/g, '[代码块已略]');
    // Remove markdown image embeds
    s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, '[图片]');
    // Collapse markdown table separator rows
    s = s.replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/gm, '');
    // Normalize whitespace
    s = s.replace(/\n{2,}/g, ' | ').replace(/[ \t]+/g, ' ').replace(/\n/g, ' ').trim();
    if (s.length <= maxChars) return s;
    return s.slice(0, Math.max(0, maxChars - 1)) + '…';
}

function readFileSliceLines(filePath, maxTailBytes = 256 * 1024) {
    if (!filePath) return [];
    try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile() || stat.size === 0) return [];
        const slice = Math.min(stat.size, maxTailBytes);
        const startOffset = stat.size - slice;
        const fd = fs.openSync(filePath, 'r');
        let raw = '';
        try {
            const buf = Buffer.alloc(slice);
            fs.readSync(fd, buf, 0, slice, startOffset);
            raw = buf.toString('utf8');
        } finally {
            fs.closeSync(fd);
        }
        let lines = raw.split('\n');
        // If we started mid-file, drop the potentially partial first line
        if (startOffset > 0 && lines.length > 1) {
            lines = lines.slice(1);
        }
        return lines.filter(l => l.trim());
    } catch {
        return [];
    }
}

function readHeadLines(filePath, maxHeadBytes = 64 * 1024) {
    if (!filePath) return [];
    try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile() || stat.size === 0) return [];
        const slice = Math.min(stat.size, maxHeadBytes);
        const fd = fs.openSync(filePath, 'r');
        let raw = '';
        try {
            const buf = Buffer.alloc(slice);
            fs.readSync(fd, buf, 0, slice, 0);
            raw = buf.toString('utf8');
        } finally {
            fs.closeSync(fd);
        }
        return raw.split('\n').filter(l => l.trim());
    } catch {
        return [];
    }
}

function parseJsonLine(line) {
    try {
        const obj = JSON.parse(line);
        return obj && typeof obj === 'object' ? obj : null;
    } catch {
        return null;
    }
}

function readConversationTail(transcriptPath, maxMessages = 6, perMessageChars = 2000) {
    if (!transcriptPath || maxMessages <= 0) return [];
    const lines = readFileSliceLines(transcriptPath, 256 * 1024);
    const collected = [];

    for (let i = lines.length - 1; i >= 0 && collected.length < maxMessages; i--) {
        const obj = parseJsonLine(lines[i]);
        if (!obj) continue;

        if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
            const text = extractUserRequestText(obj.content);
            if (!text || isOpeningTemplateText(text)) continue;
            collected.unshift({ role: 'user', content: clampText(text, perMessageChars) });
            continue;
        }

        if (obj.type === 'PLANNER_RESPONSE' && typeof obj.content === 'string' && obj.content.trim()) {
            collected.unshift({ role: 'assistant', content: clampText(obj.content, perMessageChars) });
            continue;
        }
    }

    return collected.filter((m, idx) =>
        idx === 0 || m.role !== collected[idx - 1].role || m.content !== collected[idx - 1].content
    );
}

function stripWrappingQuotes(value) {
    const s = String(value || '').trim();
    if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
        try {
            const parsed = JSON.parse(s);
            if (typeof parsed === 'string') return parsed.trim();
        } catch {
            return s.slice(1, -1).trim();
        }
    }
    return s;
}

function isManualOneRingSyncCall(tc) {
    if (!tc || typeof tc !== 'object') return false;
    const name = String(tc.name || '').trim();
    if (!name) return false;
    if (name === 'vcp_onering_sync' || name.endsWith('__vcp_onering_sync') || name.endsWith(':vcp_onering_sync')) {
        return true;
    }
    if (name === 'call_mcp_tool') {
        let args = tc.args;
        if (typeof args === 'string') {
            try { args = JSON.parse(args); } catch { return false; }
        }
        if (args && typeof args === 'object') {
            const toolName = stripWrappingQuotes(args.ToolName || args.toolName || args.tool_name || '');
            if (toolName === 'vcp_onering_sync') return true;
        }
    }
    return false;
}

function parseLatestTurnFromLines(lines) {
    const parsed = lines.map(parseJsonLine).filter(Boolean);
    let lastUserIdx = -1;
    let lastUserText = '';
    let lastUserStep = -1;

    for (let i = parsed.length - 1; i >= 0; i--) {
        const obj = parsed[i];
        if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
            const extracted = extractUserRequestText(obj.content);
            if (extracted) {
                lastUserIdx = i;
                lastUserText = extracted;
                lastUserStep = Number.isFinite(obj.step_index) ? obj.step_index : i;
                break;
            }
        }
    }

    if (lastUserIdx < 0) {
        return { userText: '', assistantText: '', hasManualOneRingSync: false, stepIndex: -1 };
    }

    let assistantText = '';
    let hasManualOneRingSync = false;

    for (let i = lastUserIdx + 1; i < parsed.length; i++) {
        const obj = parsed[i];
        if (obj.type !== 'PLANNER_RESPONSE') continue;

        if (Array.isArray(obj.tool_calls)) {
            for (const tc of obj.tool_calls) {
                if (isManualOneRingSyncCall(tc)) {
                    hasManualOneRingSync = true;
                }
            }
        }

        if (typeof obj.content === 'string' && obj.content.trim()) {
            assistantText = obj.content.trim();
        }
    }

    return {
        userText: lastUserText,
        assistantText,
        hasManualOneRingSync,
        stepIndex: lastUserStep
    };
}

function extractLatestTurn(transcriptPath) {
    const tailLines = readFileSliceLines(transcriptPath, 256 * 1024);
    if (!tailLines.length) {
        return { userText: '', assistantText: '', hasManualOneRingSync: false, stepIndex: -1 };
    }
    const result = parseLatestTurnFromLines(tailLines);
    if (result.userText) return result;

    // Fallback to a larger 1MB tail window in case large tool outputs pushed USER_INPUT out of 256KB
    const widerLines = readFileSliceLines(transcriptPath, 1024 * 1024);
    if (widerLines.length > tailLines.length) {
        return parseLatestTurnFromLines(widerLines);
    }
    return result;
}

function inspectTranscriptOrigin(transcriptPath) {
    if (!transcriptPath) return { hasUserInput: false, hasSubagentMessage: false };
    const headLines = readHeadLines(transcriptPath, 64 * 1024);
    let hasUserInput = false;
    let hasSubagentMessage = false;

    for (let i = 0; i < Math.min(headLines.length, 10); i++) {
        const obj = parseJsonLine(headLines[i]);
        if (!obj) continue;
        if (obj.type === 'USER_INPUT' && typeof obj.content === 'string' && obj.content.trim()) {
            hasUserInput = true;
        }
        if (obj.type === 'SYSTEM_MESSAGE' && typeof obj.content === 'string') {
            if (/\[Message\]\s+timestamp=[^\r\n]*\bsender=[0-9a-f-]{8,}\b/i.test(obj.content)) {
                hasSubagentMessage = true;
            }
        }
    }
    return { hasUserInput, hasSubagentMessage };
}

function isSubagentSession({ hookInput = {}, transcriptPath = '', conversationMeta = null, isSessionStart = false } = {}) {
    const convId = String(hookInput.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();

    // 1. Explicit subagent markers in hook payload or environment
    if (hookInput.isSubagent === true) return true;
    if (typeof hookInput.subagentType === 'string' && hookInput.subagentType.trim()) return true;
    if (typeof hookInput.parentConversationId === 'string' && hookInput.parentConversationId.trim()) return true;
    if (typeof hookInput.rootConversationId === 'string' && hookInput.rootConversationId.trim()
        && convId && hookInput.rootConversationId.trim() !== convId) {
        return true;
    }
    if (String(process.env.ANTIGRAVITY_PARENT_CONVERSATION_ID || '').trim()) return true;

    // 2. Authoritative ConversationService metadata when available
    const meta = conversationMeta?.metadata || conversationMeta;
    let confirmedTopLevel = false;
    if (meta && typeof meta === 'object') {
        const parentId = String(meta.parentConversationId || '').trim();
        const rootId = String(meta.rootConversationId || '').trim();
        if (parentId) return true;
        if (rootId && convId && rootId !== convId) return true;
        if (rootId && convId && rootId === convId) confirmedTopLevel = true;
    }

    // 3. Transcript inspection (subagents receive parent `[Message] ... sender=<uuid>` and never have USER_INPUT)
    const origin = inspectTranscriptOrigin(transcriptPath);
    if (origin.hasSubagentMessage && !origin.hasUserInput) return true;

    // 4. SessionStart empty-input gate: interactive user chats fire SessionStart with the user's opening prompt;
    //    subagents spawn with empty lastUserInput and no USER_INPUT step in transcript.
    if (isSessionStart && !confirmedTopLevel) {
        const rawInput = String(hookInput.lastUserInput || '').trim();
        if (!rawInput && !origin.hasUserInput) return true;
    }

    return false;
}

function detectAgentFromTranscript(transcriptPath) {
    if (!transcriptPath) return '';
    // Check tail first (in case user switched agent mid-conversation via right panel)
    const tailLines = readFileSliceLines(transcriptPath, 128 * 1024);
    for (let i = tailLines.length - 1; i >= 0; i--) {
        const obj = parseJsonLine(tailLines[i]);
        if (!obj) continue;
        if (obj.type === 'USER_INPUT' || obj.type === 'SYSTEM_MESSAGE') {
            const found = extractAgentTag(obj.content);
            if (found) return found;
        }
    }
    // Fall back to head (SessionStart / first user input)
    const headLines = readHeadLines(transcriptPath, 64 * 1024);
    for (let i = 0; i < Math.min(headLines.length, 6); i++) {
        const obj = parseJsonLine(headLines[i]);
        if (!obj) continue;
        if (obj.type === 'USER_INPUT' || obj.type === 'SYSTEM_MESSAGE') {
            const found = extractAgentTag(obj.content);
            if (found) return found;
        }
    }
    return '';
}

function resolveConversationAgent({ conversationId, lastUserInput, transcriptPath, registry, topicsPath } = {}) {
    const agents = Array.isArray(registry?.agents) ? registry.agents : [];
    const find = name => {
        const clean = String(name || '').trim();
        if (!clean) return null;
        return agents.find(a => a.name === clean || a.id === clean) || null;
    };

    // 1. Explicit inline switch marker in current user input
    const fromInput = find(extractAgentTag(lastUserInput));
    if (fromInput) return fromInput;

    // 2. Deterministic ownership in local topics.json
    if (conversationId) {
        const topic = getTopicById(conversationId, topicsPath);
        const fromTopic = find(topic?.agentName);
        if (fromTopic) return fromTopic;
    }

    // 3. Explicit marker in transcript history (handles mid-session switches or unregistered chats)
    const fromTranscript = find(detectAgentFromTranscript(transcriptPath));
    if (fromTranscript) return fromTranscript;

    // Never fall back blindly to global registry.activeAgent — keeps neutral chats clean & prevents cross-window leak
    return null;
}

// --- Atomic Session State & Cooldown Store ---

function resolveStateDir() {
    if (process.env.VCP_STUDIO_STATE_DIR) return process.env.VCP_STUDIO_STATE_DIR;
    return path.join(os.tmpdir(), 'vcp-agent-studio-hook-state');
}

function readJsonSafe(filePath, fallback = null) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
        return fallback;
    }
}

function writeJsonAtomic(filePath, data) {
    try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
        fs.renameSync(tmp, filePath);
    } catch { /* best effort only */ }
}

function sessionStatePath(conversationId) {
    return path.join(resolveStateDir(), `session-${sha256Short(conversationId)}.json`);
}

function detectTranscriptCompaction(transcriptPath) {
    if (!transcriptPath) return '';
    const lines = readFileSliceLines(transcriptPath, 256 * 1024);
    for (let i = lines.length - 1; i >= 0; i--) {
        const obj = parseJsonLine(lines[i]);
        if (!obj) continue;
        const content = typeof obj.content === 'string' ? obj.content : '';
        const type = String(obj.type || '').toUpperCase();
        if (
            content.includes('<CONTEXT_SUMMARY>')
            || type === 'CONTEXT_SUMMARY'
            || (type === 'CHECKPOINT' && /context_summary|summary/i.test(content))
        ) {
            const stepKey = Number.isFinite(obj.step_index) ? obj.step_index : i;
            return sha256Short(`${stepKey}::${type}::${content.slice(0, 240)}`);
        }
    }
    return '';
}

function loadSessionState(conversationId) {
    const raw = readJsonSafe(sessionStatePath(conversationId), null);
    if (!raw || typeof raw !== 'object') {
        return {
            lastRecalledInputHash: '',
            recentInjected: [],
            lastSyncedTurnHash: '',
            lastSeenOneRingId: 0,
            personaInjectedAtStart: false,
            personaTurnsSinceInject: 0,
            lastCompactionHash: '',
            autoFallbackTitle: ''
        };
    }
    return {
        lastRecalledInputHash: String(raw.lastRecalledInputHash || ''),
        recentInjected: Array.isArray(raw.recentInjected) ? raw.recentInjected : [],
        lastSyncedTurnHash: String(raw.lastSyncedTurnHash || ''),
        lastSeenOneRingId: Number.isSafeInteger(raw.lastSeenOneRingId) ? raw.lastSeenOneRingId : 0,
        personaInjectedAtStart: Boolean(raw.personaInjectedAtStart),
        personaTurnsSinceInject: Number.isSafeInteger(raw.personaTurnsSinceInject) ? raw.personaTurnsSinceInject : 0,
        lastCompactionHash: String(raw.lastCompactionHash || ''),
        autoFallbackTitle: String(raw.autoFallbackTitle || '')
    };
}

function saveSessionState(conversationId, state) {
    writeJsonAtomic(sessionStatePath(conversationId), state);
}

function cooldownFilePath(scopeKey) {
    return path.join(resolveStateDir(), `cooldown-${sha256Short(scopeKey)}.json`);
}

function inCooldown(scopeKey, cooldownMs) {
    if (!cooldownMs || cooldownMs <= 0) return false;
    const state = readJsonSafe(cooldownFilePath(scopeKey), null);
    return Boolean(state && Number.isFinite(state.failedAt) && Date.now() - state.failedAt < cooldownMs);
}

function markFailure(scopeKey) {
    writeJsonAtomic(cooldownFilePath(scopeKey), { failedAt: Date.now() });
}

function clearFailure(scopeKey) {
    try {
        fs.rmSync(cooldownFilePath(scopeKey), { force: true });
    } catch { /* ignore */ }
}

module.exports = {
    sha256Short,
    clampText,
    extractAgentTag,
    extractUserRequestText,
    isTrivialShortInput,
    isManualOneRingSyncCall,
    inspectTranscriptOrigin,
    isSubagentSession,
    summarizeForOneRing,
    readConversationTail,
    extractLatestTurn,
    detectAgentFromTranscript,
    detectTranscriptCompaction,
    resolveConversationAgent,
    loadSessionState,
    saveSessionState,
    inCooldown,
    markFailure,
    clearFailure
};
