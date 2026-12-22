'use strict';

/**
 * AntigravityBridge — In-process direct hybridservice plugin bridging Google Antigravity
 * with VCPToolBox native internals:
 *   1. Safe OneRing short-term cross-client read/record/list (reuses OneRingDB singleton).
 *   2. VCP-native RAGDiaryPlugin memory recall (reuses RAGDiaryPlugin singleton, 100% aligned
 *      with VChat Agent.txt modifiers, EPA dynamic K, TDB cold KB, and MetaThinking V3).
 * Runs inside vcp-main with zero cross-process SQLite lock contention and zero edits to VCP core.
 */

const path = require('node:path');
const fs = require('node:fs');
const oneRingDb = require('../OneRing/OneRingDB.js');
const oneRingMemo = require('../OneRing/OneRingMemo.js');

let projectBasePath = path.join(__dirname, '..', '..');
let runtimeConfig = {};
let initialized = false;

function formatLocalTimestamp(date = new Date()) {
    const pad = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
        `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function clampText(text, maxChars) {
    const s = String(text || '').trim();
    if (!s) return '';
    return s.length <= maxChars ? s : `${s.slice(0, maxChars - 1)}…`;
}

function sanitizeAgentName(raw) {
    const name = String(raw || '').trim();
    if (!name || /[\\/:*?"<>|\r\n]/.test(name) || name.includes('..')) {
        return '';
    }
    return name;
}

function resolveDefaultSender() {
    return String(
        runtimeConfig.ONERING_USER_NAME ||
        process.env.ONERING_USER_NAME ||
        runtimeConfig.VarUser ||
        process.env.VarUser ||
        '翔'
    ).trim();
}

async function initialize(config = {}) {
    runtimeConfig = { ...config };
    if (config.PROJECT_BASE_PATH) {
        projectBasePath = config.PROJECT_BASE_PATH;
    }
    initialized = true;
    console.log('[AntigravityBridge] Direct hybridservice initialized.');
}

async function handleRead(args) {
    const agentName = sanitizeAgentName(args.agentName || args.agent || args.maid);
    if (!agentName) {
        return { status: 'error', error: 'Invalid or missing agentName.' };
    }
    const parsedLimit = Number.parseInt(args.limit, 10);
    const limit = Number.isSafeInteger(parsedLimit) ? Math.max(1, Math.min(50, parsedLimit)) : 10;

    const memo = oneRingMemo.readMemo(agentName);
    const dbPath = path.join(projectBasePath, 'Plugin', 'OneRing', 'data', `${agentName}.db`);
    let messages = [];
    if (fs.existsSync(dbPath)) {
        const conn = oneRingDb.getDb(agentName, projectBasePath);
        // Preserve the legacy response schema and stable incremental IDs.
        // The shared SQL source filters retired versions before LIMIT.
        const source = typeof oneRingDb.activeMessageSource === 'function'
            ? oneRingDb.activeMessageSource(conn) : 'messages';
        const rows = conn.prepare(
            `SELECT id, role, senderName, frontendSource, content, timestamp
             FROM ${source}
             WHERE agentName = ?
             ORDER BY timestamp DESC, id DESC
             LIMIT ?`
        ).all(agentName, limit);
        messages = rows.reverse();
    }

    return {
        status: 'success',
        result: JSON.stringify({
            agentName,
            memo: memo ? {
                summary: memo.summary || '',
                generatedAt: memo.generatedAt || memo.editedAt || null,
                sourceMessageCount: memo.sourceMessageCount ?? null
            } : null,
            messageCount: messages.length,
            messages
        })
    };
}

async function handleRecord(args) {
    const agentName = sanitizeAgentName(args.agentName || args.agent || args.maid);
    if (!agentName) {
        return { status: 'error', error: 'Invalid or missing agentName.' };
    }

    const userText = clampText(args.userText, 4000);
    const assistantText = clampText(args.assistantText, 4000);
    if (!userText && !assistantText) {
        return { status: 'error', error: 'At least one of userText or assistantText must be non-empty.' };
    }

    const senderName = clampText(args.senderName, 64) || resolveDefaultSender();
    const frontendSource = clampText(args.frontendSource, 64) || 'Antigravity';
    const maxRecords = Number.parseInt(args.maxRecords, 10);
    const effectiveMax = Number.isSafeInteger(maxRecords) && maxRecords > 0 ? maxRecords : 100;

    const now = new Date();
    if (Object.prototype.hasOwnProperty.call(args, 'syncTurnId')) {
        const enabled = String(
            runtimeConfig.ONERING_ANTIGRAVITY_IDENTITY
            ?? process.env.ONERING_ANTIGRAVITY_IDENTITY
            ?? 'false'
        ).toLowerCase() === 'true';
        // Never silently downgrade an explicitly idempotent write to a
        // legacy insert. Older callers omit syncTurnId and remain unchanged.
        if (!enabled) {
            return {
                status: 'error',
                error: 'Antigravity identity recording is disabled.'
            };
        }
        const { recordTurn } = require('./AntigravityTurnIdentity.js');
        const result = recordTurn({
            db: oneRingDb, projectBasePath, agentName, frontendSource,
            conversationId: args.conversationId,
            syncTurnId: args.syncTurnId,
            userText, assistantText, senderName,
            maxRecords: effectiveMax,
            timestamp: formatLocalTimestamp(now)
        });
        return { status: 'success', result: JSON.stringify(result) };
    }

    const inserted = [];

    if (userText) {
        const res = oneRingDb.insertMessage(agentName, {
            role: 'user',
            senderName,
            frontendSource,
            content: userText,
            timestamp: formatLocalTimestamp(now),
            maxRecords: effectiveMax
        }, projectBasePath);
        inserted.push({ role: 'user', id: res.lastInsertRowid });
    }

    if (assistantText) {
        const replyDate = new Date(now.getTime() + 1000);
        const res = oneRingDb.insertMessage(agentName, {
            role: 'assistant',
            senderName: agentName,
            frontendSource,
            content: assistantText,
            timestamp: formatLocalTimestamp(replyDate),
            maxRecords: effectiveMax
        }, projectBasePath);
        inserted.push({ role: 'assistant', id: res.lastInsertRowid });
    }

    return {
        status: 'success',
        result: JSON.stringify({
            agentName,
            frontendSource,
            insertedCount: inserted.length,
            inserted
        })
    };
}

async function handleList() {
    const agents = oneRingMemo.listAgentNames();
    return {
        status: 'success',
        result: JSON.stringify({ agents })
    };
}

let cachedRagPlugin = null;
function getRagDiaryPlugin() {
    if (cachedRagPlugin) return cachedRagPlugin;
    try {
        cachedRagPlugin = require('../RAGDiaryPlugin/RAGDiaryPlugin.js');
        return cachedRagPlugin;
    } catch {
        return null;
    }
}

function resolveAgentFilePath(agentName) {
    const rawDir = String(runtimeConfig.AGENT_DIR_PATH || process.env.AGENT_DIR_PATH || '').trim();
    const agentDir = rawDir
        ? (path.isAbsolute(rawDir) ? rawDir : path.resolve(projectBasePath, rawDir))
        : path.join(projectBasePath, 'Agent');
    return path.join(agentDir, `${agentName}.txt`);
}

function extractAgentMemoryLines(rawText, options = {}) {
    const {
        includeMetaV3 = true,
        includeTdb = true,
        includeMetaV2 = false,
        includeTimeline = false
    } = options;

    const clean = String(rawText || '').replace(/^\uFEFF/, '');
    let region = '';
    const startTag = '<---VCP记忆思维区Start--->';
    const endTag = '<---VCP记忆思维区End--->';
    const startIdx = clean.indexOf(startTag);
    const endIdx = clean.indexOf(endTag);
    if (startIdx >= 0 && endIdx > startIdx) {
        region = clean.slice(startIdx + startTag.length, endIdx);
    } else {
        // Fallback: take header section before OneRing / Persona section
        const lines = clean.split(/\r?\n/);
        const head = [];
        for (const line of lines) {
            if (/OneRing|##\s*核心身份|角色核心|AgentSoul/i.test(line)) break;
            head.push(line);
            if (head.length >= 25) break;
        }
        region = head.join('\n');
    }

    const kept = [];
    let placeholderCount = 0;
    for (const rawLine of region.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (/^[—\-=]+.*[—\-=]+$/.test(line)) continue;
        if (/\[\[OneRing/i.test(line) || (/\{\{[^}]+\}\}/.test(line) && !/\{\{[^}]*日记本[^}]*\}\}/.test(line))) continue;

        const isMetaV3 = /\[\[VCP元思考V3/i.test(line);
        const isMetaV2 = !isMetaV3 && /\[\[VCP元思考/i.test(line);
        const isTimeline = /\[\[VCPTimeLine/i.test(line);
        const isTdb = /《《[^》]*知识库[^》]*》》|\[\[[^\]]*知识库[^\]]*\]\]/.test(line);
        const isDiaryOrLicense = /\[\[[^\]]*日记本[^\]]*\]\]|《《[^》]*日记本[^》]*》》|\{\{[^}]*日记本[^}]*\}\}|<<[^>]+>>|\[\[AIMemo\s*=\s*True\]\]/i.test(line);

        if (isMetaV3) {
            if (includeMetaV3) { kept.push(line); placeholderCount++; }
            continue;
        }
        if (isMetaV2) {
            if (includeMetaV2) { kept.push(line); placeholderCount++; }
            continue;
        }
        if (isTimeline) {
            if (includeTimeline) { kept.push(line); placeholderCount++; }
            continue;
        }
        if (isTdb) {
            if (includeTdb) { kept.push(line); placeholderCount++; }
            continue;
        }
        if (isDiaryOrLicense) {
            kept.push(line);
            if (!/\[\[AIMemo\s*=\s*True\]\]/i.test(line)) placeholderCount++;
        }
    }

    return { blockText: kept.join('\n'), placeholderCount };
}

function cleanExpandedMemoryText(text) {
    return String(text || '')
        .replace(/<!--\s*VCP_RAG_BLOCK_[\s\S]*?-->/g, '')
        .replace(/\r\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function parseBool(val, defaultVal) {
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
        const s = val.trim().toLowerCase();
        if (s === 'true' || s === '1') return true;
        if (s === 'false' || s === '0') return false;
    }
    return defaultVal;
}

async function handleRecall(args, signal = null) {
    const startedAt = Date.now();
    const agentName = sanitizeAgentName(args.agentName || args.agent || args.maid);
    if (!agentName) {
        return { status: 'error', error: 'Invalid or missing agentName.' };
    }
    const query = String(args.query || '').trim();
    if (!query) {
        return { status: 'error', error: 'Missing query.' };
    }

    const ragPlugin = getRagDiaryPlugin();
    if (!ragPlugin || typeof ragPlugin.processMessages !== 'function') {
        return { status: 'error', error: 'RAGDiaryPlugin singleton unavailable.' };
    }

    const agentFile = resolveAgentFilePath(agentName);
    if (!fs.existsSync(agentFile)) {
        return { status: 'error', error: `Agent config file not found: Agent/${agentName}.txt` };
    }

    const includeMetaV3 = parseBool(args.includeMetaV3, true);
    const includeTdb = parseBool(args.includeTdb, true);
    const includeMetaV2 = parseBool(args.includeMetaV2, false);
    const includeTimeline = parseBool(args.includeTimeline, false);
    const parsedMaxChars = Number.parseInt(args.maxChars, 10);
    const maxChars = Number.isSafeInteger(parsedMaxChars)
        ? Math.max(1000, Math.min(16000, parsedMaxChars))
        : 9000;

    const rawAgentText = fs.readFileSync(agentFile, 'utf8');
    const { blockText, placeholderCount } = extractAgentMemoryLines(rawAgentText, {
        includeMetaV3,
        includeTdb,
        includeMetaV2,
        includeTimeline
    });
    if (!blockText || placeholderCount === 0) {
        return {
            status: 'success',
            result: JSON.stringify({
                agentName,
                source: 'vcp-native-rag',
                expandedText: '',
                metaFormula: null,
                placeholderCount: 0,
                elapsedMs: Date.now() - startedAt
            })
        };
    }

    const conv = [];
    if (Array.isArray(args.conversation)) {
        for (const m of args.conversation.slice(-12)) {
            if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
            const c = String(m.content || '').trim();
            if (c) conv.push({ role: m.role, content: c });
        }
    }
    if (!conv.length || conv[conv.length - 1].role !== 'user' || conv[conv.length - 1].content !== query) {
        conv.push({ role: 'user', content: query });
    }

    const syntheticMessages = [
        { role: 'system', content: blockText },
        ...conv
    ];

    const processed = await ragPlugin.processMessages(
        syntheticMessages,
        signal ? { signal } : undefined
    );
    const outMessages = Array.isArray(processed) ? processed : syntheticMessages;

    let expandedText = '';
    let metaFormula = null;
    if (outMessages[0] && typeof outMessages[0].content === 'string') {
        expandedText = cleanExpandedMemoryText(outMessages[0].content);
    }

    // Capture ephemeral V3 formula if emitted as a separate message
    for (let i = 1; i < outMessages.length; i++) {
        const msg = outMessages[i];
        if (!msg || typeof msg.content !== 'string') continue;
        if (msg.__vcpMetaThinkingV3__ === true || /^\s*\$\$势陷\[/.test(msg.content)) {
            metaFormula = msg.content.trim();
            break;
        }
    }

    // If V3 replaced in-place inside expandedText, keep it intact (and also surface in metaFormula)
    if (!metaFormula && expandedText) {
        const inlineV3 = expandedText.match(/\$\$势陷\[[^\n]+\$\$/);
        if (inlineV3) metaFormula = inlineV3[0].trim();
    }

    // Strip any unexpanded placeholder lines (e.g. if a disabled feature didn't expand)
    expandedText = expandedText
        .split('\n')
        .filter(line => !/^\s*(?:思维拓扑:)?\[\[VCP(?:元思考|TimeLine)[^\]]*\]\]\s*$/i.test(line))
        .join('\n')
        .trim();

    if (expandedText.length > maxChars) {
        expandedText = `${expandedText.slice(0, maxChars - 1)}…`;
    }

    return {
        status: 'success',
        result: JSON.stringify({
            agentName,
            source: 'vcp-native-rag',
            expandedText,
            metaFormula,
            placeholderCount,
            elapsedMs: Date.now() - startedAt
        })
    };
}

async function processToolCall(args = {}, directContext = {}) {
    if (!initialized) {
        await initialize({});
    }
    const command = String(args.command || '').trim();
    try {
        if (command === 'read') return await handleRead(args);
        if (command === 'record') return await handleRecord(args);
        if (command === 'list') return await handleList();
        if (command === 'recall') return await handleRecall(args, directContext?.signal || null);
        return { status: 'error', error: `Unsupported command: ${command || '(empty)'}. Use read, record, list, or recall.` };
    } catch (err) {
        return { status: 'error', error: err?.message || 'AntigravityBridge execution failed.' };
    }
}

async function shutdown() {
    initialized = false;
    console.log('[AntigravityBridge] Direct hybridservice shut down.');
}

module.exports = {
    initialize,
    processToolCall,
    shutdown
};
