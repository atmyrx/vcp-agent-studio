'use strict';

/**
 * OneRingBridge — In-process direct hybridservice plugin for safe OneRing read/record.
 * Runs inside vcp-main and reuses OneRingDB's singleton SQLite connection cache
 * to eliminate cross-process SQLite lock contention.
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
        'User'
    ).trim();
}

async function initialize(config = {}) {
    runtimeConfig = { ...config };
    if (config.PROJECT_BASE_PATH) {
        projectBasePath = config.PROJECT_BASE_PATH;
    }
    initialized = true;
    console.log('[OneRingBridge] Direct hybridservice initialized.');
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
        const rows = conn.prepare(
            `SELECT id, role, senderName, frontendSource, content, timestamp
             FROM messages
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

async function processToolCall(args = {}) {
    if (!initialized) {
        await initialize({});
    }
    const command = String(args.command || '').trim();
    try {
        if (command === 'read') return await handleRead(args);
        if (command === 'record') return await handleRecord(args);
        if (command === 'list') return await handleList();
        return { status: 'error', error: `Unsupported command: ${command || '(empty)'}. Use read, record, or list.` };
    } catch (err) {
        return { status: 'error', error: err?.message || 'OneRingBridge execution failed.' };
    }
}

async function shutdown() {
    initialized = false;
    console.log('[OneRingBridge] Direct hybridservice shut down.');
}

module.exports = {
    initialize,
    processToolCall,
    shutdown
};
