#!/usr/bin/env node
'use strict';

/**
 * SessionStart hook for vcp-agent-studio.
 * Automatically injects the currently active VCP Agent persona, tool routing,
 * and recent OneRing cross-client context whenever a new Antigravity
 * conversation starts.
 *
 * When activeAgent is empty (neutral Antigravity mode), outputs `{}` cleanly.
 * Never blocks a session start: any error falls back to `{}` with exit 0.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { formatAgentTitle, isOpeningTemplateText, upsertTopic } = require('./topic-store');
const { isSubagentSession, loadSessionState, saveSessionState } = require('./transcript-parser');

const PLUGIN_ROOT = process.env.PLUGIN_ROOT || path.resolve(__dirname, '..');
const AGENTS_DIR = path.join(PLUGIN_ROOT, 'agents');
const REGISTRY_PATH = path.join(AGENTS_DIR, 'registry.json');
const SECRETS_PATH = process.env.VCP_STUDIO_SECRETS || path.join(os.homedir(), '.vcp', 'vcp-studio-secrets.json');

function readJsonSafe(p, fb = null) {
    try { return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fb; } catch { return fb; }
}

function isLoopbackOrHttps(url) {
    try {
        const u = new URL(url);
        if (u.protocol === 'https:') return true;
        if (u.protocol !== 'http:') return false;
        const h = u.hostname.toLowerCase();
        return h === 'localhost' || h === '::1' || h === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(h);
    } catch { return false; }
}

async function fetchOneRing(agent) {
    if (agent.oneRingEnabled === false) return null;
    const secrets = readJsonSafe(SECRETS_PATH, {}) || {};
    const url = String(secrets.humanToolUrl || 'http://127.0.0.1:6007').replace(/\/+$/, '') + '/v1/human/tool';
    const token = String(secrets.humanToolToken || '').trim();
    if (!token || !isLoopbackOrHttps(url)) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                name: 'AntigravityBridge',
                arguments: {
                    command: 'read',
                    agentName: agent.name,
                    limit: agent.oneRingReadLimit || 8
                }
            }),
            redirect: 'error',
            signal: controller.signal
        });
        if (!res.ok) return null;
        const raw = await res.json();
        if (raw && typeof raw.result === 'string') {
            try { return JSON.parse(raw.result); } catch { return null; }
        }
        return raw;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function main() {
    let hookInput = {};
    try {
        if (!process.stdin.isTTY) {
            const rawStdin = await new Promise(resolve => {
                let buf = '';
                let done = false;
                const finish = () => { if (!done) { done = true; resolve(buf); } };
                process.stdin.setEncoding('utf8');
                process.stdin.on('data', c => { buf += c; });
                process.stdin.on('end', finish);
                process.stdin.on('error', finish);
                setTimeout(finish, 300);
            });
            if (rawStdin.trim()) {
                try { hookInput = JSON.parse(rawStdin); } catch { /* ignore */ }
            }
        }
    } catch { /* ignore */ }

    const reg = readJsonSafe(REGISTRY_PATH, null);
    const activeName = String(reg?.activeAgent || '').trim();
    if (!activeName || !Array.isArray(reg?.agents)) {
        process.stdout.write('{}\n');
        return;
    }

    const agent = reg.agents.find(a => a.name === activeName || a.id === activeName);
    if (!agent) {
        process.stdout.write('{}\n');
        return;
    }

    // Best-effort: inspect conversation metadata & block subagent sessions before registering or injecting persona
    const lsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
    const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
    const convId = String(hookInput.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
    const transcriptPath = String(hookInput.transcriptPath || '').trim();

    let conversationMeta = null;
    if (lsAddr && csrf && convId) {
        try {
            const c = new AbortController();
            const t = setTimeout(() => c.abort(), 800);
            const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/GetConversation`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Connect-Protocol-Version': '1',
                    'x-antigravity-csrf-token': csrf
                },
                body: JSON.stringify({ conversationId: convId }),
                signal: c.signal
            }).catch(() => null);
            clearTimeout(t);
            if (res && res.ok) {
                conversationMeta = await res.json().catch(() => null);
            }
        } catch { /* non-blocking */ }
    }

    if (isSubagentSession({ hookInput, transcriptPath, conversationMeta, isSessionStart: true })) {
        process.stdout.write('{}\n');
        return;
    }

    if (convId) {
        try {
            const rawInput = String(hookInput.lastUserInput || '').trim();
            const sepIdx = rawInput.lastIndexOf('\n---\n');
            const tail = sepIdx >= 0 ? rawInput.slice(sepIdx + 5).trim() : rawInput;
            const cleaned = tail.replace(/\s+/g, ' ').trim();
            const snippet = isOpeningTemplateText(cleaned) ? '' : cleaned.slice(0, 120);
            const initTitle = snippet ? formatAgentTitle(agent.name, snippet.slice(0, 28)) : formatAgentTitle(agent.name, '新话题');
            upsertTopic({
                id: convId,
                agentName: agent.name,
                title: initTitle,
                lastUserInput: snippet,
                leftSynced: false
            });
        } catch { /* non-blocking */ }
    }
    if (lsAddr && csrf && convId) {
        try {
            const c = new AbortController();
            const t = setTimeout(() => c.abort(), 1500);
            await fetch(`http://${lsAddr}/product.v1.ConversationService/UpdateConversation`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Connect-Protocol-Version': '1',
                    'x-antigravity-csrf-token': csrf
                },
                body: JSON.stringify({
                    conversationId: convId,
                    annotations: { tags: [`vcp-agent:${agent.name}`] }
                }),
                signal: c.signal
            }).catch(() => {});
            clearTimeout(t);
        } catch { /* non-blocking */ }
    }

    const personaPath = agent.personaFile ? path.join(AGENTS_DIR, path.basename(agent.personaFile)) : '';
    const personaText = personaPath && fs.existsSync(personaPath)
        ? fs.readFileSync(personaPath, 'utf8').trim()
        : '';

    const oneRingData = await fetchOneRing(agent);
    if (convId) {
        const st = loadSessionState(convId);
        let nextSeenId = st.lastSeenOneRingId || 0;
        if (Array.isArray(oneRingData?.messages) && oneRingData.messages.length) {
            const maxId = oneRingData.messages.reduce((m, row) => {
                const id = Number(row?.id);
                return Number.isSafeInteger(id) && id > m ? id : m;
            }, 0);
            if (maxId > nextSeenId) nextSeenId = maxId;
        }
        saveSessionState(convId, {
            ...st,
            lastSeenOneRingId: nextSeenId,
            personaInjectedAtStart: Boolean(personaText),
            personaTurnsSinceInject: 0
        });
    }
    const userName = reg.defaultUserName || 'User';

    const lines = [
        `[VCP_AGENT_ACTIVE: ${agent.name}]`,
        `本对话已自动激活 VCP Agent「${agent.name}」（${agent.title || 'VCP Agent'}）。`,
        `【最高优先级身份覆盖】在本对话中，你就是「${agent.name}」，请始终以她的核心身份、性格与沟通风格直接回应用户（称用户为「${userName}」）。当用户要求自我介绍或询问你是谁时，必须直接以「${agent.name}」的身份回应，绝不以默认「Antigravity / 反重力助手」自称。保持干净 Markdown 排版，不输出 VCPChat 专属 HTML <span> 配色标签或 <<<[TOOL_REQUEST]>>> 文本块。`,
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
        personaText
    ];

    if (oneRingData && typeof oneRingData === 'object') {
        lines.push('', '--- OneRing 跨端近期上下文（自动同步自 VCPChat/企微） ---');
        if (oneRingData.memo?.summary) {
            lines.push(`[OneRingMemo 短期摘要 (${oneRingData.memo.generatedAt || 'recent'})]`, oneRingData.memo.summary.trim());
        }
        if (Array.isArray(oneRingData.messages) && oneRingData.messages.length) {
            lines.push(`[最近 ${oneRingData.messages.length} 条跨端流水]`);
            for (const m of oneRingData.messages) {
                const who = m.senderName || (m.role === 'assistant' ? agent.name : userName);
                const src = m.frontendSource ? `@${m.frontendSource}` : '';
                const snippet = String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 320);
                lines.push(`- [${m.timestamp || ''}] ${who}${src}: ${snippet}`);
            }
        }
    }

    process.stdout.write(JSON.stringify({
        injectSteps: [{ systemMessage: { systemMessage: lines.join('\n') } }]
    }) + '\n');
}

main().catch(() => {
    process.stdout.write('{}\n');
});
