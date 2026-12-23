'use strict';

const SENSITIVE_KEY_RE = /(?:token|secret|password|passwd|apikey|api_key|authorization|cookie|credential)/i;
const PRIORITY_ARG_KEYS = [
    'projectId', 'workspace', 'path', 'file', 'folder', 'title',
    'query', 'symbol', 'target', 'batchId', 'nodeId', 'id',
    'code', 'stock', 'symbols', 'date', 'limit', 'reason'
];
const COMMAND_KEYS = new Set(['command', 'action', 'mode', 'cmd', 'op']);

function truncateText(text, maxChars = 180) {
    const s = String(text ?? '');
    if (s.length <= maxChars) return s;
    return `${s.slice(0, Math.max(0, maxChars - 1))}…`;
}

function collapseWhitespace(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function redactObject(value, depth = 0) {
    if (value == null || typeof value !== 'object') return value;
    if (depth > 6) return '[Nested]';
    if (Array.isArray(value)) {
        return value.map(item => redactObject(item, depth + 1));
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
        if (SENSITIVE_KEY_RE.test(k)) {
            out[k] = '***';
        } else {
            out[k] = redactObject(v, depth + 1);
        }
    }
    return out;
}

function extractCallArgs(rec) {
    const cc = rec?.callContent;
    if (!cc || typeof cc !== 'object') return {};
    if (cc.arguments && typeof cc.arguments === 'object' && !Array.isArray(cc.arguments)) {
        return cc.arguments;
    }
    if (!Array.isArray(cc)) {
        const clone = { ...cc };
        delete clone.tool_name;
        delete clone.toolName;
        return clone;
    }
    return {};
}

function extractRecordCommand(rec) {
    const args = extractCallArgs(rec);
    for (const k of ['command', 'action', 'mode', 'cmd', 'op']) {
        const v = args[k];
        if (typeof v === 'string' && v.trim()) {
            return v.trim();
        }
    }
    return '';
}

function resolveRecordCaller(rec) {
    const sig = String(rec?.callerSignature || '').trim();
    if (sig) return sig;
    const args = extractCallArgs(rec);
    for (const k of ['maid', 'agentName', 'senderName', 'caller', 'agent']) {
        const v = args[k];
        if (typeof v === 'string' && v.trim()) {
            return v.trim();
        }
    }
    return '';
}

function formatSourceLabel(sourceNode) {
    const raw = String(sourceNode || '').trim();
    if (!raw) return 'VCP';
    if (raw === 'human/tool') return '反重力';
    if (raw === 'local' || raw === 'vcp') return 'VCPChat';
    return raw;
}

function formatTimeLabel(isoStr, nowDate = new Date()) {
    const raw = String(isoStr || '').trim();
    if (!raw) return '';
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return raw.slice(0, 19);
    const pad = n => String(n).padStart(2, '0');
    const hhmmss = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    const sameDay = d.getFullYear() === nowDate.getFullYear()
        && d.getMonth() === nowDate.getMonth()
        && d.getDate() === nowDate.getDate();
    if (sameDay) return hhmmss;
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatArgValue(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'boolean' || typeof v === 'number') return String(v);
    if (typeof v === 'string') {
        const clean = collapseWhitespace(v);
        if (!clean) return '';
        if (clean.length > 48) return `${clean.slice(0, 47)}…`;
        return clean;
    }
    if (Array.isArray(v)) {
        if (!v.length) return '[]';
        const simple = v.every(x => typeof x === 'string' || typeof x === 'number');
        if (simple && v.length <= 3) return `[${v.join(',')}]`;
        return `[${v.length}项]`;
    }
    if (typeof v === 'object') {
        const keys = Object.keys(v);
        return `{${keys.length}键}`;
    }
    return '';
}

function summarizeCallArgs(rec, maxChars = 150) {
    const args = extractCallArgs(rec);
    const keys = Object.keys(args);
    if (!keys.length) return '';

    const ordered = [
        ...PRIORITY_ARG_KEYS.filter(k => Object.prototype.hasOwnProperty.call(args, k)),
        ...keys.filter(k => !PRIORITY_ARG_KEYS.includes(k))
    ];

    const parts = [];
    for (const k of ordered) {
        if (COMMAND_KEYS.has(k)) continue;
        if (k === 'maid' || k === 'agentName') continue;
        if (SENSITIVE_KEY_RE.test(k)) {
            parts.push(`${k}=***`);
            continue;
        }
        const v = args[k];
        if (typeof v === 'string' && v.length > 120 && (k === 'content' || k === 'replace' || k === 'target' || k === 'text')) {
            parts.push(`${k}=[${v.length}字]`);
            continue;
        }
        const rendered = formatArgValue(v);
        if (rendered) {
            parts.push(`${k}=${rendered}`);
        }
        if (parts.length >= 5) break;
    }
    return truncateText(parts.join(' · '), maxChars);
}

function unwrapReturnPreviewText(returnContent) {
    if (returnContent == null) return '';
    if (typeof returnContent === 'string') return returnContent;
    if (typeof returnContent === 'object') {
        if (returnContent.__preview && typeof returnContent.preview === 'string') {
            return returnContent.preview;
        }
        if (typeof returnContent.result === 'string') {
            return returnContent.result;
        }
        if (typeof returnContent.message === 'string') {
            return returnContent.message;
        }
        try {
            return JSON.stringify(redactObject(returnContent));
        } catch {
            return String(returnContent);
        }
    }
    return String(returnContent);
}

function summarizeCallReturn(rec, maxChars = 180) {
    if (rec?.errorText) {
        return truncateText(collapseWhitespace(rec.errorText), maxChars);
    }
    const raw = unwrapReturnPreviewText(rec?.returnContent);
    if (!raw) return '';
    return truncateText(collapseWhitespace(raw), maxChars);
}

function formatDetailBlock(value, maxChars = 12000) {
    if (value == null) return '';
    let target = value;
    if (typeof target === 'string') {
        const trimmed = target.trim();
        if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
            try {
                target = JSON.parse(trimmed);
            } catch { /* keep string */ }
        }
    }
    let text;
    if (typeof target === 'string') {
        text = target;
    } else {
        try {
            text = JSON.stringify(redactObject(target), null, 2);
        } catch {
            text = String(target);
        }
    }
    if (text.length > maxChars) {
        return `${text.slice(0, maxChars)}\n... (已截断，总长 ${text.length} 字符)`;
    }
    return text;
}

function normalizeToolCallRecord(rec, opts = {}) {
    const { includeDetail = false, nowDate = new Date() } = opts;
    const rawStatus = String(rec?.status || (rec?.success === false ? 'failure' : 'success')).trim().toLowerCase();
    const out = {
        id: String(rec?.id || ''),
        toolName: String(rec?.toolName || '(unknown)'),
        command: extractRecordCommand(rec),
        status: rawStatus || 'unknown',
        success: rec?.success !== false && rawStatus !== 'failure' && rawStatus !== 'error',
        durationMs: Number.isFinite(Number(rec?.durationMs)) ? Number(rec.durationMs) : null,
        startedAt: String(rec?.startedAt || ''),
        finishedAt: String(rec?.finishedAt || ''),
        timeLabel: formatTimeLabel(rec?.startedAt, nowDate),
        caller: resolveRecordCaller(rec),
        sourceNode: String(rec?.sourceNode || ''),
        sourceLabel: formatSourceLabel(rec?.sourceNode),
        argsPreview: summarizeCallArgs(rec),
        returnPreview: summarizeCallReturn(rec),
        errorText: rec?.errorText ? String(rec.errorText) : null,
        hasMultimodal: Boolean(rec?.hasMultimodal)
    };
    if (includeDetail) {
        out.callDetail = formatDetailBlock(rec?.callContent);
        out.returnDetail = formatDetailBlock(rec?.returnContent);
    }
    return out;
}

function filterAndNormalizeRecords(records, opts = {}) {
    const {
        scope = 'all', // 'all' | 'antigravity' | 'agent'
        agentName = '',
        includeOneRing = false,
        status = 'all', // 'all' | 'success' | 'failure' | 'running'
        toolName = '',
        search = '',
        limit = 30,
        nowDate = new Date()
    } = opts;

    const cleanAgent = String(agentName || '').trim().toLowerCase();
    const cleanTool = String(toolName || '').trim().toLowerCase();
    const cleanSearch = String(search || '').trim().toLowerCase();
    const cleanStatus = String(status || 'all').trim().toLowerCase();
    const maxItems = Math.max(1, Math.min(100, Number(limit) || 30));

    const result = [];
    for (const raw of (Array.isArray(records) ? records : [])) {
        if (!includeOneRing && String(raw?.toolName || '') === 'AntigravityBridge') {
            continue;
        }
        const item = normalizeToolCallRecord(raw, { includeDetail: false, nowDate });
        if (!includeOneRing && item.toolName === 'ProjectForge' && item.caller === 'health-probe') {
            continue;
        }
        if (scope === 'antigravity' && item.sourceNode !== 'human/tool') {
            continue;
        }
        if (scope === 'agent' && cleanAgent) {
            if (item.caller.toLowerCase() !== cleanAgent) continue;
        }
        if (cleanStatus && cleanStatus !== 'all' && item.status !== cleanStatus) {
            continue;
        }
        if (cleanTool && !item.toolName.toLowerCase().includes(cleanTool)) {
            continue;
        }
        if (cleanSearch) {
            const hay = `${item.id} ${item.toolName} ${item.command} ${item.caller} ${item.argsPreview} ${item.returnPreview} ${item.errorText || ''}`.toLowerCase();
            if (!hay.includes(cleanSearch)) continue;
        }
        result.push(item);
        if (result.length >= maxItems) break;
    }
    return result;
}

module.exports = {
    extractCallArgs,
    extractRecordCommand,
    resolveRecordCaller,
    formatSourceLabel,
    formatTimeLabel,
    summarizeCallArgs,
    summarizeCallReturn,
    formatDetailBlock,
    normalizeToolCallRecord,
    filterAndNormalizeRecords
};
