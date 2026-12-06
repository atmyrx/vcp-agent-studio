'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CATEGORIES = [
    { id: 'project', name: '工程项目', color: '#3b82f6' },
    { id: 'knowledge', name: '知识路标', color: '#8b5cf6' },
    { id: 'pending', name: '待续未完', color: '#f59e0b' },
    { id: 'pinned', name: '重点置顶', color: '#ef4444' },
    { id: 'archived', name: '定案归档', color: '#10b981' }
];

const VALID_CATEGORY_IDS = new Set(DEFAULT_CATEGORIES.map(c => c.id));

function resolveStorePath(customPath) {
    if (customPath) return customPath;
    if (process.env.VCP_STUDIO_TOPICS_PATH) return process.env.VCP_STUDIO_TOPICS_PATH;
    const root = process.env.VCP_STUDIO_PLUGIN_ROOT || process.env.PLUGIN_ROOT || path.resolve(__dirname, '..');
    return path.join(root, 'agents', 'topics.json');
}

function escapeRegExp(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripAgentPrefix(agentName, rawTitle) {
    const clean = String(rawTitle || '').trim();
    if (!clean) return '';
    if (!agentName) return clean;
    const re = new RegExp(`^(?:\\[${escapeRegExp(agentName)}\\]\\s*)+`);
    return clean.replace(re, '').trim();
}

function formatAgentTitle(agentName, rawTitle) {
    const agent = String(agentName || '').trim();
    const base = stripAgentPrefix(agent, rawTitle);
    if (!agent) return base || '新话题';
    return `[${agent}] ${base || '新话题'}`;
}

function isOpeningTemplateText(text) {
    const clean = String(text || '').trim();
    if (!clean) return true;
    if (/^\[VCP_AGENT_ACTIVE:/i.test(clean)) return true;
    if (/^(?:\[[^\]]+\]\s*)?请以[「『"]?[^」』"\s]+[」』"]?的身份简短回应/.test(clean)) return true;
    if (/^请在本话题开场后把本对话标题规范为/.test(clean)) return true;
    if (/^请用内置\s*conversations\s*技能/.test(clean)) return true;
    if (/^请直接输出这条可点击跳转链接/.test(clean)) return true;
    return false;
}

function isPlaceholderTitle(agentName, title) {
    const base = stripAgentPrefix(agentName, title);
    if (!base) return true;
    if (/^(新话题|新对话|\(未命名话题\))(\s+\d{2}:\d{2})?$/.test(base)) return true;
    if (isOpeningTemplateText(base)) return true;
    return false;
}

function normalizeTopic(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = String(raw.id || '').trim();
    const agentName = String(raw.agentName || '').trim();
    if (!id || !agentName) return null;
    const categoryId = typeof raw.categoryId === 'string' && VALID_CATEGORY_IDS.has(raw.categoryId)
        ? raw.categoryId
        : null;
    const now = new Date().toISOString();
    return {
        id,
        agentName,
        title: formatAgentTitle(agentName, raw.title || '新话题'),
        categoryId,
        note: typeof raw.note === 'string' ? raw.note.replace(/\r\n?/g, '\n').trim().slice(0, 300) : '',
        pinned: Boolean(raw.pinned),
        archived: Boolean(raw.archived),
        deleteProtected: Boolean(raw.deleteProtected),
        lastUserInput: typeof raw.lastUserInput === 'string' ? raw.lastUserInput.replace(/\s+/g, ' ').trim().slice(0, 140) : '',
        createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : now,
        updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : now,
        leftSynced: Boolean(raw.leftSynced)
    };
}

function loadTopicStore(customPath) {
    const filePath = resolveStorePath(customPath);
    try {
        if (!fs.existsSync(filePath)) {
            return { version: 1, categories: DEFAULT_CATEGORIES.map(c => ({ ...c })), topics: [] };
        }
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        const topics = Array.isArray(parsed?.topics)
            ? parsed.topics.map(normalizeTopic).filter(Boolean)
            : [];
        return {
            version: 1,
            categories: DEFAULT_CATEGORIES.map(c => ({ ...c })),
            topics
        };
    } catch {
        return { version: 1, categories: DEFAULT_CATEGORIES.map(c => ({ ...c })), topics: [] };
    }
}

function saveTopicStore(store, customPath) {
    const filePath = resolveStorePath(customPath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const payload = {
        version: 1,
        categories: DEFAULT_CATEGORIES.map(c => ({ ...c })),
        topics: Array.isArray(store?.topics) ? store.topics.map(normalizeTopic).filter(Boolean) : []
    };
    const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, filePath);
    return payload;
}

function upsertTopic(entry, customPath) {
    const store = loadTopicStore(customPath);
    const id = String(entry?.id || '').trim();
    if (!id) throw new Error('Missing topic conversationId.');

    const idx = store.topics.findIndex(t => t.id === id);
    const now = new Date().toISOString();

    if (idx >= 0) {
        const prev = store.topics[idx];
        const nextAgent = String(entry.agentName || prev.agentName || '').trim();
        const incomingTitle = typeof entry.title === 'string' ? entry.title.trim() : '';
        let nextTitle = prev.title;
        if (incomingTitle) {
            const incomingIsPlaceholder = isPlaceholderTitle(nextAgent, incomingTitle);
            const prevIsPlaceholder = isPlaceholderTitle(nextAgent, prev.title);
            if (!incomingIsPlaceholder || prevIsPlaceholder || entry.forceTitle) {
                nextTitle = formatAgentTitle(nextAgent, incomingTitle);
            }
        }
        const updated = normalizeTopic({
            ...prev,
            agentName: nextAgent,
            title: nextTitle,
            categoryId: entry.categoryId !== undefined ? entry.categoryId : prev.categoryId,
            note: typeof entry.note === 'string' ? entry.note : prev.note,
            pinned: typeof entry.pinned === 'boolean' ? entry.pinned : prev.pinned,
            archived: typeof entry.archived === 'boolean' ? entry.archived : prev.archived,
            deleteProtected: typeof entry.deleteProtected === 'boolean' ? entry.deleteProtected : prev.deleteProtected,
            lastUserInput: typeof entry.lastUserInput === 'string' && entry.lastUserInput.trim()
                ? entry.lastUserInput
                : prev.lastUserInput,
            updatedAt: entry.updatedAt || now,
            leftSynced: typeof entry.leftSynced === 'boolean' ? entry.leftSynced : prev.leftSynced
        });
        store.topics[idx] = updated;
        saveTopicStore(store, customPath);
        return updated;
    }

    const agentName = String(entry?.agentName || '').trim();
    if (!agentName) throw new Error('Missing agentName for new topic.');
    const created = normalizeTopic({
        id,
        agentName,
        title: entry.title || '新话题',
        categoryId: entry.categoryId ?? null,
        note: entry.note || '',
        pinned: Boolean(entry.pinned),
        archived: Boolean(entry.archived),
        deleteProtected: Boolean(entry.deleteProtected),
        lastUserInput: entry.lastUserInput || '',
        createdAt: entry.createdAt || now,
        updatedAt: entry.updatedAt || now,
        leftSynced: Boolean(entry.leftSynced)
    });
    store.topics.unshift(created);
    saveTopicStore(store, customPath);
    return created;
}

function updateTopic(id, patch = {}, customPath) {
    const store = loadTopicStore(customPath);
    const targetId = String(id || '').trim();
    const idx = store.topics.findIndex(t => t.id === targetId);
    if (idx < 0) throw new Error(`Topic not found: ${targetId}`);

    const prev = store.topics[idx];
    const nextAgent = typeof patch.agentName === 'string' && patch.agentName.trim()
        ? patch.agentName.trim()
        : prev.agentName;
    const titleChanged = typeof patch.title === 'string' && patch.title.trim().length > 0;
    const nextTitle = titleChanged ? formatAgentTitle(nextAgent, patch.title) : formatAgentTitle(nextAgent, prev.title);

    const updated = normalizeTopic({
        ...prev,
        agentName: nextAgent,
        title: nextTitle,
        categoryId: patch.categoryId !== undefined ? (patch.categoryId || null) : prev.categoryId,
        note: typeof patch.note === 'string' ? patch.note : prev.note,
        pinned: typeof patch.pinned === 'boolean' ? patch.pinned : prev.pinned,
        archived: typeof patch.archived === 'boolean' ? patch.archived : prev.archived,
        deleteProtected: typeof patch.deleteProtected === 'boolean' ? patch.deleteProtected : prev.deleteProtected,
        lastUserInput: typeof patch.lastUserInput === 'string' ? patch.lastUserInput : prev.lastUserInput,
        updatedAt: patch.updatedAt || new Date().toISOString(),
        leftSynced: typeof patch.leftSynced === 'boolean'
            ? patch.leftSynced
            : (titleChanged || typeof patch.pinned === 'boolean' || typeof patch.archived === 'boolean' ? false : prev.leftSynced)
    });
    store.topics[idx] = updated;
    saveTopicStore(store, customPath);
    return updated;
}

function deleteTopic(id, options = {}, customPath) {
    const store = loadTopicStore(customPath);
    const targetId = String(id || '').trim();
    const idx = store.topics.findIndex(t => t.id === targetId);
    if (idx < 0) return { deleted: false, reason: 'not_found' };

    const target = store.topics[idx];
    if (target.deleteProtected && !options.force) {
        throw new Error(`话题「${target.title}」已开启防误删保护，请先解锁再删除。`);
    }
    store.topics.splice(idx, 1);
    saveTopicStore(store, customPath);
    return { deleted: true, topic: target };
}

function getTopicById(id, customPath) {
    const store = loadTopicStore(customPath);
    return store.topics.find(t => t.id === String(id || '').trim()) || null;
}

function getTopicCounts(customPath) {
    const store = loadTopicStore(customPath);
    const counts = {};
    for (const t of store.topics) {
        if (!counts[t.agentName]) counts[t.agentName] = { active: 0, archived: 0, total: 0 };
        counts[t.agentName].total += 1;
        if (t.archived) counts[t.agentName].archived += 1;
        else counts[t.agentName].active += 1;
    }
    return counts;
}

function listTopicsByAgent(agentName, options = {}, customPath) {
    const store = loadTopicStore(customPath);
    const name = String(agentName || '').trim();
    const includeArchived = Boolean(options.includeArchived);
    const categoryId = typeof options.categoryId === 'string' && options.categoryId ? options.categoryId : null;
    const pinnedOnly = Boolean(options.pinnedOnly);
    const query = typeof options.query === 'string' ? options.query.trim().toLowerCase() : '';

    const owned = store.topics.filter(t => !name || t.agentName === name);
    const filtered = owned
        .filter(t => includeArchived || !t.archived)
        .filter(t => !pinnedOnly || t.pinned)
        .filter(t => !categoryId || t.categoryId === categoryId)
        .filter(t => {
            if (!query) return true;
            return t.title.toLowerCase().includes(query)
                || (t.note || '').toLowerCase().includes(query)
                || (t.lastUserInput || '').toLowerCase().includes(query);
        })
        .sort((a, b) => {
            if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
            return String(b.updatedAt).localeCompare(String(a.updatedAt));
        });

    return {
        categories: store.categories,
        topics: filtered,
        countsByAgent: getTopicCounts(customPath)
    };
}

module.exports = {
    DEFAULT_CATEGORIES,
    resolveStorePath,
    stripAgentPrefix,
    formatAgentTitle,
    isOpeningTemplateText,
    isPlaceholderTitle,
    loadTopicStore,
    saveTopicStore,
    upsertTopic,
    updateTopic,
    deleteTopic,
    getTopicById,
    getTopicCounts,
    listTopicsByAgent
};
