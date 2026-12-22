'use strict';

/**
 * ProjectForge V5 adapter for vcp-agent-studio (zero external dependencies).
 *
 * Supports dual-track transport:
 *   - Optional direct VCPChat `forgeGateway` (`POST http://127.0.0.1:<port>/projectforge/mcp`)
 *     when `forgeGatewayUrl` / `forgeGatewayPort` and `forgeGatewayToken` (32+ chars) are configured.
 *   - Automatic fallback to VCPToolBox HumanTool (`ProjectForge` on port 6007) when the gateway
 *     is unconfigured, disabled (HTTP 404), unreachable pre-connect (ECONNREFUSED/ENOTFOUND),
 *     or for commands not yet exposed on the gateway (e.g. `UpdateHome`).
 *
 * Never falls back or retries mid-flight failures on non-read-only commands (uncertain write outcome).
 */

const PF_V5_COMMANDS = [
    'CreateWorkspace', 'ListWorkspaces', 'CreateProject', 'ListProjects',
    'SearchProjects', 'GetProject', 'RegisterWorkTopic', 'UpdateHome', 'UpdateTodos',
    'ReadCode', 'Outline', 'FindSymbol', 'References', 'Query', 'Bash', 'Trace',
    'EditCode', 'ResolveEdit', 'CreateFile', 'RemoveFile', 'MoveFile', 'MoveCode',
    'CopyCode', 'Rollback', 'SearchHistory', 'GetNodeDiff', 'SubmitReport',
    'DeleteProjects', 'RestoreProjects', 'PurgeProjects', 'EvalSymbol',
    'MountRepo', 'ListMounts', 'RemoveMount', 'FederatedImpact', 'Search'
];

// Commands currently exposed by VCPChat/VCPDistributedServer/forgeGateway.js (tools.cjs + search.cjs).
// `UpdateHome` is intentionally excluded until upstream adds `pf_update_home` to tools.cjs.
const GATEWAY_SUPPORTED_COMMANDS = new Set(PF_V5_COMMANDS.filter(c => c !== 'UpdateHome'));

const READ_ONLY_COMMANDS = new Set([
    'ListWorkspaces', 'ListProjects', 'SearchProjects', 'GetProject',
    'ReadCode', 'Outline', 'FindSymbol', 'References', 'Trace',
    'SearchHistory', 'GetNodeDiff', 'ListMounts', 'FederatedImpact', 'Search'
]);

const FAILURE_STATUSES = new Set([
    'error', 'failed', 'conflict', 'rejected', 'unknown', 'planningRejected', 'syntaxRejected'
]);

const STRUCTURED_COMMANDS = new Set([
    'EvalSymbol', 'Query', 'Bash', 'EditCode', 'CreateFile'
]);

const SNAKE_TO_COMMAND = new Map(
    PF_V5_COMMANDS.map(cmd => [toGatewayToolName(cmd), cmd])
);
const LOWER_TO_COMMAND = new Map(
    PF_V5_COMMANDS.map(cmd => [cmd.toLowerCase(), cmd])
);

function toGatewayToolName(command) {
    return `pf_${String(command || '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}`;
}

function normalizeCommandName(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (PF_V5_COMMANDS.includes(s)) return s;
    const lower = s.toLowerCase();
    if (SNAKE_TO_COMMAND.has(lower)) return SNAKE_TO_COMMAND.get(lower);
    if (LOWER_TO_COMMAND.has(lower)) return LOWER_TO_COMMAND.get(lower);
    return s;
}

function isReadOnlyCommand(command, params = {}) {
    const cmd = normalizeCommandName(command);
    if (cmd === 'Query') {
        return params?.commit !== true;
    }
    return READ_ONLY_COMMANDS.has(cmd);
}

function resolveCommandTimeoutMs(command) {
    const cmd = normalizeCommandName(command);
    if (cmd === 'Bash') return 185000;
    if (cmd === 'EvalSymbol' || cmd === 'Query' || cmd === 'EditCode' || cmd === 'FederatedImpact') {
        return 125000;
    }
    return 115000;
}

function resolveGatewayUrl(secrets) {
    const rawUrl = String(secrets?.forgeGatewayUrl || '').trim().replace(/\/+$/, '');
    if (rawUrl) return rawUrl;
    const port = Number(secrets?.forgeGatewayPort);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        return `http://127.0.0.1:${port}`;
    }
    return '';
}

function hasGatewayConfig(secrets) {
    const url = resolveGatewayUrl(secrets);
    const token = String(secrets?.forgeGatewayToken || process.env.PROJECTFORGE_MCP_TOKEN || '').trim();
    return Boolean(url && token.length >= 32);
}

function isPreConnectNetworkError(err) {
    const code = err?.code || err?.cause?.code || '';
    const msg = String(err?.message || '');
    return code === 'ECONNREFUSED'
        || code === 'ENOTFOUND'
        || code === 'EAI_AGAIN'
        || /ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(msg);
}

function isUncertainWriteError(err) {
    const msg = String(err?.message || '');
    return err?.name === 'AbortError'
        || err?.name === 'TimeoutError'
        || /timed out|timeout|aborted|socket hang up|ECONNRESET|OUTCOME_UNKNOWN|CONNECTION_LOST|service closed/i.test(msg);
}

function unwrapRawPayload(raw) {
    if (!raw || typeof raw !== 'object') return raw;
    if (Array.isArray(raw.content)) return raw;
    if (raw.result && typeof raw.result === 'object' && Array.isArray(raw.result.content)) {
        return {
            ...raw.result,
            details: raw.result.details || raw.details,
            status: raw.result.status || raw.status,
            isError: raw.isError === true || raw.result.isError === true || raw.status === 'error'
        };
    }
    if (typeof raw.result === 'string') {
        try {
            const parsed = JSON.parse(raw.result);
            if (parsed && typeof parsed === 'object') {
                if (Array.isArray(parsed.content)) {
                    return {
                        ...parsed,
                        details: parsed.details || raw.details,
                        isError: raw.isError === true || parsed.isError === true || raw.status === 'error'
                    };
                }
                return parsed;
            }
        } catch {
            // Keep string fallback below.
        }
    }
    return raw;
}

function convertContentParts(parts) {
    return parts.map(part => {
        if (!part || typeof part !== 'object') {
            return { type: 'text', text: String(part ?? '') };
        }
        if (part.type === 'text') {
            return { type: 'text', text: String(part.text ?? '') };
        }
        if (part.type === 'image_url') {
            const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
            const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\r\n]*)$/.exec(url || '');
            if (!match) {
                return { type: 'text', text: '[Media omitted: unsupported non-data URL; no network request was made.]' };
            }
            const [, mimeType, data] = match;
            if (mimeType.startsWith('image/')) {
                return { type: 'image', mimeType, data: data.replace(/\s/g, '') };
            }
            if (mimeType.startsWith('audio/')) {
                return { type: 'audio', mimeType, data: data.replace(/\s/g, '') };
            }
            return { type: 'text', text: `[Media omitted: inline ${mimeType} rendering is not supported.]` };
        }
        return { type: 'text', text: JSON.stringify(part) };
    });
}

function formatProjectForgeResult(raw, meta = {}) {
    const command = normalizeCommandName(meta.command || '');
    const transport = meta.transport || 'humanTool';
    const unwrapped = unwrapRawPayload(raw);

    if (typeof unwrapped === 'string') {
        return {
            isError: false,
            content: [{ type: 'text', text: unwrapped }],
            structuredContent: { command, transport }
        };
    }

    if (!unwrapped || typeof unwrapped !== 'object') {
        return {
            isError: false,
            content: [{ type: 'text', text: String(unwrapped ?? '') }],
            structuredContent: { command, transport }
        };
    }

    const details = (unwrapped.details && typeof unwrapped.details === 'object') ? unwrapped.details : {};
    const effectiveCommand = normalizeCommandName(details.command || command);
    const status = details.status ?? unwrapped.status;
    const capsuleId = details.capsuleId || unwrapped.capsuleId || null;
    const draftRevision = details.draftRevision || unwrapped.draftRevision || null;

    const queryCommitFailed = effectiveCommand === 'Query'
        && details.intent === 'commit'
        && (Boolean(details.commitError) || FAILURE_STATUSES.has(details.commit?.status));

    let failed = false;
    if (effectiveCommand === 'EvalSymbol') {
        if (typeof status === 'string') {
            failed = !['returned', 'passed', 'ambiguous'].includes(status);
        } else {
            failed = unwrapped.isError === true || unwrapped.status === 'error';
        }
    } else if (effectiveCommand === 'Bash') {
        failed = (Object.prototype.hasOwnProperty.call(details, 'ok') ? details.ok !== true : false)
            || unwrapped.isError === true
            || unwrapped.status === 'error';
    } else if (effectiveCommand === 'Query') {
        failed = unwrapped.isError === true
            || unwrapped.status === 'error'
            || FAILURE_STATUSES.has(status)
            || queryCommitFailed;
    } else {
        failed = unwrapped.isError === true
            || unwrapped.status === 'error'
            || FAILURE_STATUSES.has(status);
    }

    const content = Array.isArray(unwrapped.content)
        ? convertContentParts(unwrapped.content)
        : [{ type: 'text', text: JSON.stringify(unwrapped, null, 2) }];

    if (capsuleId) {
        const joinedText = content.filter(c => c.type === 'text').map(c => c.text).join('\n');
        if (!joinedText.includes(String(capsuleId))) {
            const revPart = draftRevision ? `, draftRevision=${draftRevision}` : '';
            content.push({
                type: 'text',
                text: `[Draft Capsule: capsuleId=${capsuleId}${revPart}]`
            });
        }
    }

    const includeStructured = STRUCTURED_COMMANDS.has(effectiveCommand)
        || Boolean(capsuleId)
        || Boolean(Object.keys(details).length)
        || typeof unwrapped.deterministic === 'boolean';

    const result = {
        content,
        ...(failed ? { isError: true } : {})
    };

    if (includeStructured) {
        result.structuredContent = {
            ...details,
            ...(capsuleId ? { capsuleId } : {}),
            ...(draftRevision ? { draftRevision } : {}),
            ...(typeof unwrapped.deterministic === 'boolean' ? { deterministic: unwrapped.deterministic } : {}),
            command: effectiveCommand || command,
            transport
        };
    }

    return result;
}

function buildErrorResult({ message, command, transport, deterministic = true, capsuleId = null, draftRevision = null, isWrite = false }) {
    const suffix = (!deterministic && isWrite)
        ? ' Write outcome uncertain — check VCPChat / SearchHistory before retrying.'
        : '';
    const revPart = draftRevision ? `, draftRevision=${draftRevision}` : '';
    const capsuleHint = capsuleId && !String(message).includes(String(capsuleId))
        ? `\n[Draft Capsule: capsuleId=${capsuleId}${revPart}]`
        : '';
    return {
        isError: true,
        content: [{ type: 'text', text: `${message}${suffix}${capsuleHint}` }],
        structuredContent: {
            command,
            transport,
            deterministic: Boolean(deterministic),
            ...(capsuleId ? { capsuleId } : {}),
            ...(draftRevision ? { draftRevision } : {})
        }
    };
}

async function invokeProjectForgeV5({
    command: rawCommand,
    params = {},
    maid = '',
    transport = 'auto',
    secrets = {},
    fetchJson,
    callHumanTool
}) {
    const command = normalizeCommandName(rawCommand);
    if (!command) {
        return buildErrorResult({
            message: 'Missing ProjectForge command.',
            command: '',
            transport: 'none',
            deterministic: true
        });
    }

    const mode = ['auto', 'gateway', 'humantool'].includes(transport) ? transport : 'auto';
    const cleanParams = (params && typeof params === 'object' && !Array.isArray(params)) ? { ...params } : {};
    const resolvedMaid = String(cleanParams.maid || cleanParams.valet || cleanParams.agent || maid || '').trim();
    const timeoutMs = resolveCommandTimeoutMs(command);
    const readOnly = isReadOnlyCommand(command, cleanParams);

    const gatewayUrl = resolveGatewayUrl(secrets);
    const gatewayToken = String(secrets?.forgeGatewayToken || process.env.PROJECTFORGE_MCP_TOKEN || '').trim();
    const gatewayReady = Boolean(gatewayUrl && gatewayToken.length >= 32);
    const gatewaySupportsCmd = GATEWAY_SUPPORTED_COMMANDS.has(command);

    const shouldTryGateway = mode === 'gateway' || (mode === 'auto' && gatewayReady && gatewaySupportsCmd);

    if (shouldTryGateway) {
        if (!gatewayReady) {
            return buildErrorResult({
                message: 'forgeGateway is not configured (set forgeGatewayUrl/forgeGatewayPort and 32+ char forgeGatewayToken).',
                command,
                transport: 'forgeGateway',
                deterministic: true
            });
        }
        if (!gatewaySupportsCmd) {
            return buildErrorResult({
                message: `Command "${command}" is not exposed on forgeGateway; use transport="auto" or "humantool".`,
                command,
                transport: 'forgeGateway',
                deterministic: true
            });
        }
        if (!resolvedMaid) {
            return buildErrorResult({
                message: `forgeGateway requires a unique caller signature (agentName / maid) for "${command}".`,
                command,
                transport: 'forgeGateway',
                deterministic: true
            });
        }

        const gwArgs = { ...cleanParams };
        delete gwArgs.command;
        if (!gwArgs.maid && !gwArgs.valet && !gwArgs.agent) {
            gwArgs.maid = resolvedMaid;
        }

        try {
            const res = await fetchJson(
                `${gatewayUrl}/projectforge/mcp`,
                {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${gatewayToken}`
                    },
                    body: JSON.stringify({
                        name: toGatewayToolName(command),
                        args: gwArgs
                    })
                },
                timeoutMs
            );

            if (res.ok) {
                return formatProjectForgeResult(res.data, { command, transport: 'forgeGateway' });
            }

            if (res.status === 404 && mode === 'auto' && command !== 'Search') {
                // Gateway disabled on VChat — request was never executed, safe to fall back.
            } else if (res.status === 400 && res.data && typeof res.data === 'object' && typeof res.data.error === 'string') {
                return buildErrorResult({
                    message: res.data.error.slice(0, 16384),
                    command,
                    transport: 'forgeGateway',
                    deterministic: res.data.deterministic === true,
                    capsuleId: res.data.capsuleId || null,
                    draftRevision: res.data.draftRevision || null,
                    isWrite: !readOnly
                });
            } else {
                const detail = typeof res.data === 'object' ? JSON.stringify(res.data) : String(res.data || '');
                return buildErrorResult({
                    message: `forgeGateway ${command} failed (HTTP ${res.status}): ${detail.slice(0, 1000)}`,
                    command,
                    transport: 'forgeGateway',
                    deterministic: res.status === 401 || res.status === 403 || res.status === 404,
                    isWrite: !readOnly
                });
            }
        } catch (err) {
            if (isPreConnectNetworkError(err) && mode === 'auto' && command !== 'Search') {
                // Pre-connect failure means the request never reached VChat — safe to fall back.
            } else {
                return buildErrorResult({
                    message: `forgeGateway ${command} error: ${err?.message || String(err)}`,
                    command,
                    transport: 'forgeGateway',
                    deterministic: !isUncertainWriteError(err),
                    isWrite: !readOnly
                });
            }
        }
    }

    if (command === 'Search') {
        return buildErrorResult({
            message: 'Command "Search" (pf_search) requires direct forgeGateway (set forgeGatewayUrl/forgeGatewayPort and forgeGatewayToken), or use command="Query" with q.search(...) via HumanTool.',
            command,
            transport: 'humanTool',
            deterministic: true
        });
    }

    const pfArgs = { ...cleanParams, command };
    if (!pfArgs.maid && !pfArgs.valet && !pfArgs.agent && resolvedMaid) {
        pfArgs.maid = resolvedMaid;
    }

    try {
        const raw = await callHumanTool('ProjectForge', pfArgs, timeoutMs);
        return formatProjectForgeResult(raw, { command, transport: 'humanTool' });
    } catch (err) {
        return buildErrorResult({
            message: `HumanTool ProjectForge.${command} error: ${err?.message || String(err)}`,
            command,
            transport: 'humanTool',
            deterministic: !isUncertainWriteError(err),
            isWrite: !readOnly
        });
    }
}

module.exports = {
    PF_V5_COMMANDS,
    GATEWAY_SUPPORTED_COMMANDS,
    FAILURE_STATUSES,
    toGatewayToolName,
    normalizeCommandName,
    isReadOnlyCommand,
    resolveCommandTimeoutMs,
    resolveGatewayUrl,
    hasGatewayConfig,
    formatProjectForgeResult,
    invokeProjectForgeV5
};
