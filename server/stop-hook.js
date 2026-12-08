#!/usr/bin/env node
'use strict';

/**
 * Stop hook for vcp-agent-studio.
 * Runs non-blocking at the end of a turn to:
 *   1. Keep the local VCP topic registry (`agents/topics.json`) up to date
 *      with latest activity time & snippet (strictly scoped to VCP Agent chats).
 *   2. Automatically sync a concise turn summary back to OneRing via
 *      `AntigravityBridge` (frontendSource="Antigravity") when enabled for the
 *      owning Agent — deduplicated and skipped if the model already called
 *      `vcp_onering_sync` manually in this turn.
 *   3. Best-effort align left-sidebar `[AgentName]` prefix if ConversationService
 *      credentials are present in the hook environment.
 * Always exits 0 with `{}` so it never blocks or loops the conversation.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
    formatAgentTitle,
    isOpeningTemplateText,
    isPlaceholderTitle,
    getTopicById,
    upsertTopic
} = require('./topic-store');
const {
    sha256Short,
    extractUserRequestText,
    isTrivialShortInput,
    isSubagentSession,
    summarizeForOneRing,
    extractLatestTurn,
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

function readJsonSafe(p, fb = null) {
    try { return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fb; } catch { return fb; }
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

function readStdin(timeoutMs = 350) {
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

async function callConversationService(addr, csrf, method, body, timeoutMs = 1500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(`http://${addr}/product.v1.ConversationService/${method}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Connect-Protocol-Version': '1',
                'x-antigravity-csrf-token': csrf
            },
            body: JSON.stringify(body),
            signal: controller.signal
        });
        if (!res.ok) return null;
        return await res.json();
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function normalizeCompareText(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
}

function buildTurnHash(agentName, latest, userText, assistantText) {
    return sha256Short(`${agentName}::${latest.stepIndex}::${userText}::${assistantText.slice(0, 120)}`);
}

async function extractLatestTurnWithRetry({ transcriptPath, expectedUserText, agentName, lastSyncedTurnHash }) {
    const retryDelayRaw = Number(process.env.VCP_STUDIO_STOP_RETRY_MS);
    const retryDelayMs = Number.isFinite(retryDelayRaw) && retryDelayRaw >= 10 && retryDelayRaw <= 600
        ? retryDelayRaw
        : 180;
    const maxAttempts = 3;
    const expectedNorm = normalizeCompareText(expectedUserText);

    let latest = extractLatestTurn(transcriptPath);
    for (let attempt = 1; attempt < maxAttempts; attempt++) {
        const latestUserNorm = normalizeCompareText(latest.userText);
        const hasAssistant = Boolean(String(latest.assistantText || '').trim());
        const userMismatch = Boolean(expectedNorm) && latestUserNorm !== expectedNorm;

        let staleSameHash = false;
        if (hasAssistant && lastSyncedTurnHash) {
            const candidateUser = summarizeForOneRing(latest.userText || expectedUserText, 400);
            const candidateAssistant = summarizeForOneRing(latest.assistantText, 600);
            if (candidateUser && candidateAssistant) {
                const candidateHash = buildTurnHash(agentName, latest, candidateUser, candidateAssistant);
                staleSameHash = candidateHash === lastSyncedTurnHash && Boolean(expectedNorm);
            }
        }

        if (hasAssistant && !userMismatch && !staleSameHash) {
            break;
        }
        await sleep(retryDelayMs);
        latest = extractLatestTurn(transcriptPath);
    }
    return latest;
}

async function syncTurnToOneRing({ agent, defaultUserName, convId, transcriptPath, lastUserInput }) {
    if (!agent || agent.oneRingEnabled === false || agent.autoOneRingSync === false) return;
    if (!transcriptPath) return;

    const secrets = readJsonSafe(SECRETS_PATH, {}) || {};
    const humanToolUrl = String(secrets.humanToolUrl || 'http://127.0.0.1:6007').replace(/\/+$/, '');
    const humanToolToken = String(secrets.humanToolToken || '').trim();
    if (!humanToolUrl || !humanToolToken || !isEndpointAllowed(humanToolUrl)) return;

    const cooldownScope = `onering:${humanToolUrl}`;
    if (inCooldown(cooldownScope, 30000)) return;

    const expectedUser = extractUserRequestText(lastUserInput);
    if (expectedUser && (isOpeningTemplateText(expectedUser) || isTrivialShortInput(expectedUser))) return;

    const sessionState = loadSessionState(convId);
    const latest = await extractLatestTurnWithRetry({
        transcriptPath,
        expectedUserText: expectedUser,
        agentName: agent.name,
        lastSyncedTurnHash: sessionState.lastSyncedTurnHash
    });
    if (latest.hasManualOneRingSync) return;

    const rawUser = latest.userText || expectedUser;
    if (!rawUser || isOpeningTemplateText(rawUser) || isTrivialShortInput(rawUser)) return;

    const userText = summarizeForOneRing(rawUser, 400);
    const assistantText = summarizeForOneRing(latest.assistantText, 600);
    if (!userText || !assistantText) return;

    const turnHash = buildTurnHash(agent.name, latest, userText, assistantText);
    if (sessionState.lastSyncedTurnHash === turnHash) return;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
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
                    command: 'record',
                    agentName: agent.name,
                    userText,
                    assistantText,
                    senderName: defaultUserName || 'User',
                    frontendSource: 'Antigravity',
                    maxRecords: 300
                }
            }),
            redirect: 'error',
            signal: controller.signal
        });
        if (!res.ok) {
            markFailure(cooldownScope);
            return;
        }
        clearFailure(cooldownScope);
        let nextSeenId = sessionState.lastSeenOneRingId || 0;
        try {
            const rawResp = await res.json();
            const parsed = (rawResp && typeof rawResp.result === 'string') ? JSON.parse(rawResp.result) : rawResp;
            if (Array.isArray(parsed?.inserted)) {
                for (const item of parsed.inserted) {
                    const id = Number(item?.id);
                    if (Number.isSafeInteger(id) && id > nextSeenId) nextSeenId = id;
                }
            }
        } catch { /* ignore */ }
        saveSessionState(convId, {
            ...sessionState,
            lastSyncedTurnHash: turnHash,
            lastSeenOneRingId: nextSeenId
        });
    } catch {
        markFailure(cooldownScope);
    } finally {
        clearTimeout(timer);
    }
}

async function main() {
    const watchdog = setTimeout(() => {
        process.stdout.write('{}\n');
        process.exit(0);
    }, 6500);
    watchdog.unref();

    let hookInput = {};
    try {
        const raw = await readStdin(350);
        if (raw.trim()) hookInput = JSON.parse(raw);
    } catch { /* ignore */ }

    const convId = String(hookInput.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
    if (!convId) {
        process.stdout.write('{}\n');
        return;
    }

    const reg = readJsonSafe(REGISTRY_PATH, null);
    const transcriptPath = String(hookInput.transcriptPath || '').trim();
    const rawLastInput = String(hookInput.lastUserInput || '').trim();

    if (isSubagentSession({ hookInput, transcriptPath, isSessionStart: false })) {
        process.stdout.write('{}\n');
        return;
    }

    const agent = resolveConversationAgent({
        conversationId: convId,
        lastUserInput: rawLastInput,
        transcriptPath,
        registry: reg
    });

    // Strict boundary: neutral Antigravity sessions are never touched
    if (!agent) {
        process.stdout.write('{}\n');
        return;
    }

    const agentName = agent.name;
    const existing = getTopicById(convId);
    const cleanedInput = extractUserRequestText(rawLastInput);
    const snippet = (!cleanedInput || isOpeningTemplateText(cleanedInput))
        ? ''
        : cleanedInput.replace(/\s+/g, ' ').slice(0, 120);
    const now = new Date().toISOString();

    let resolvedTitle = existing?.title || '';
    let leftSynced = Boolean(existing?.leftSynced);
    let pinned = existing?.pinned;
    let archived = existing?.archived;

    const lsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
    const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
    const sessionState = loadSessionState(convId);

    if (lsAddr && csrf) {
        const rawConv = await callConversationService(lsAddr, csrf, 'GetConversation', { conversationId: convId });
        const conv = rawConv?.conversation || rawConv;
        if (conv && conv.id) {
            if (isSubagentSession({ hookInput, transcriptPath, conversationMeta: conv, isSessionStart: false })) {
                process.stdout.write('{}\n');
                return;
            }
            const curAnnTitle = String(conv.annotations?.title || '').trim();
            const curSummary = String(conv.state?.summary || '').trim();
            if (typeof conv.annotations?.pinned === 'boolean') pinned = conv.annotations.pinned;
            if (typeof conv.annotations?.archived === 'boolean') archived = conv.annotations.archived;

            const hasValidSummary = Boolean(curSummary && !isPlaceholderTitle(agentName, curSummary));
            const isAutoFallback = Boolean(sessionState.autoFallbackTitle && curAnnTitle === sessionState.autoFallbackTitle);

            // Prefer user-edited title; upgrade temporary snippet title once Antigravity generates summary;
            // fall back to first user snippet on turn 1 so left sidebar gets [AgentName] prefix immediately.
            let candidate = '';
            let usedSnippetFallback = false;
            if (curAnnTitle && !isPlaceholderTitle(agentName, curAnnTitle) && !(isAutoFallback && hasValidSummary)) {
                candidate = curAnnTitle;
            } else if (hasValidSummary) {
                candidate = curSummary;
            } else if (snippet && !isPlaceholderTitle(agentName, snippet)) {
                candidate = snippet.slice(0, 28);
                usedSnippetFallback = true;
            }

            if (candidate && !isPlaceholderTitle(agentName, candidate)) {
                const desiredTitle = formatAgentTitle(agentName, candidate);
                resolvedTitle = desiredTitle;
                const curTags = Array.isArray(conv.annotations?.tags) ? conv.annotations.tags : [];
                const agentTag = `vcp-agent:${agentName}`;
                const needUpdate = curAnnTitle !== desiredTitle || !curTags.includes(agentTag);
                if (needUpdate) {
                    const updated = await callConversationService(lsAddr, csrf, 'UpdateConversation', {
                        conversationId: convId,
                        annotations: {
                            title: desiredTitle,
                            tags: [...new Set([...curTags, agentTag])]
                        }
                    });
                    if (updated && (updated.id || updated.conversation?.id || updated.annotations)) {
                        leftSynced = true;
                        saveSessionState(convId, {
                            ...loadSessionState(convId),
                            autoFallbackTitle: usedSnippetFallback ? desiredTitle : ''
                        });
                    }
                } else {
                    leftSynced = true;
                }
            }
        }
    }

    const fallbackTitle = (!resolvedTitle || isPlaceholderTitle(agentName, resolvedTitle)) && snippet
        ? formatAgentTitle(agentName, snippet.slice(0, 28))
        : (resolvedTitle || formatAgentTitle(agentName, '新话题'));

    try {
        upsertTopic({
            id: convId,
            agentName,
            title: fallbackTitle,
            lastUserInput: snippet || existing?.lastUserInput || '',
            pinned: typeof pinned === 'boolean' ? pinned : Boolean(existing?.pinned),
            archived: typeof archived === 'boolean' ? archived : Boolean(existing?.archived),
            updatedAt: now,
            leftSynced
        });
    } catch { /* non-blocking */ }

    // Auto OneRing sync on clean turn completion
    const reason = String(hookInput.terminationReason || '');
    if (!reason || reason === 'NO_TOOL_CALL') {
        await syncTurnToOneRing({
            agent,
            defaultUserName: reg?.defaultUserName || 'User',
            convId,
            transcriptPath,
            lastUserInput: rawLastInput
        });
    }

    process.stdout.write('{}\n');
}

main().catch(() => {
    process.stdout.write('{}\n');
});
