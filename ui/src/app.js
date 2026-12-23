import {
    App,
    applyDocumentTheme,
    applyHostStyleVariables
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'VCP Agents', version: '1.3.0' }, {});

const DEFAULT_CATEGORIES = [
    { id: 'project', name: '工程项目', color: '#3b82f6' },
    { id: 'knowledge', name: '知识路标', color: '#8b5cf6' },
    { id: 'pending', name: '待续未完', color: '#f59e0b' },
    { id: 'pinned', name: '重点置顶', color: '#ef4444' },
    { id: 'archived', name: '定案归档', color: '#10b981' }
];

const ACCENT_SWATCHES = [
    '#3b82f6', '#38bdf8', '#6366f1', '#a855f7',
    '#10b981', '#f59e0b', '#ec4899', '#ef4444'
];

let state = {
    activeAgent: '',
    agents: [],
    availableDiaries: [],
    importableVcpAgents: [],
    health: null,
    topicsAvailable: true,
    liveSyncAvailable: false,
    topicCategories: DEFAULT_CATEGORIES,
    topicCounts: {},
    topicsError: null,
    topics: []
};

let activeTab = 'topics'; // 'topics' | 'tcr' | 'manage'
let demoMaskMode = false;
let editingAgentName = null;
let confirmDeleteAgentName = null;
let diaryFilter = '';
let caps = {};

let includeArchivedTopics = false;
let topicFilterCat = 'all';
let topicSearchQuery = '';
let editingTopicId = null;
let confirmDeleteTopicId = null;

let oneRingState = {
    collapsed: false,
    loading: false,
    loadedFor: '',
    available: true,
    memo: '',
    messages: [],
    error: null
};

const ASTROLABE_PALETTE = ['#f59e0b', '#38bdf8', '#fb7185', '#34d399', '#a78bfa', '#f97316'];
const THREAD_KIND_LABELS = { follow_up: '惦记', agreement: '约定', shared_event: '经历', curiosity: '好奇' };
const ASTRO_BG_STARS = Array.from({ length: 42 }, (_, i) => ({
    rx: ((i * 73 + 19) % 100) / 100,
    ry: ((i * 41 + 31) % 100) / 100,
    r: 0.6 + (i % 3) * 0.42,
    a: 0.16 + ((i * 17) % 36) / 100,
    tw: 0.8 + (i % 5) * 0.35
}));

let soulState = {
    collapsed: false,
    loading: false,
    loadedFor: '',
    available: false,
    data: null,
    error: null,
    hours: 0,
    focusId: null,
    hoverId: null
};
let soulRafId = 0;
let soulLastTs = 0;
let soulAnimTime = 0;
let soulHitNodes = [];
let soulCanvasEl = null;
let soulStageEl = null;
let soulReasonEl = null;
let soulRowMap = new Map();
let soulTickBtns = [];

let tcrState = {
    available: true,
    loading: false,
    loadedOnce: false,
    total: 0,
    fetchedAt: '',
    error: null,
    records: []
};
let tcrScope = 'all';
let tcrStatus = 'all';
let tcrIncludeOneRing = false;
let tcrSearch = '';
let tcrAutoRefresh = false;
let tcrTimerId = null;
let tcrRequestSeq = 0;
const tcrDetails = new Map();
const tcrExpandedIds = new Set();
const tcrLoadingDetailIds = new Set();

let toastTimerId = null;
const $ = id => document.getElementById(id);

function showToast(msg, type = '', durationMs = 3200) {
    const el = $('toast');
    if (!el) return;
    if (toastTimerId) {
        clearTimeout(toastTimerId);
        toastTimerId = null;
    }
    if (!msg) {
        el.className = 'toast';
        return;
    }
    const prefix = type === 'ok' ? '✓ ' : (type === 'err' ? '✕ ' : '');
    el.textContent = prefix + msg;
    el.className = 'toast show' + (type ? ` ${type}` : '');
    if (durationMs > 0) {
        toastTimerId = setTimeout(() => {
            el.className = 'toast';
            toastTimerId = null;
        }, durationMs);
    }
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function maskForDemo(str) {
    const raw = String(str ?? '');
    if (!demoMaskMode || !raw) return raw;
    return raw
        .replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`]+/gi, '<HOME>')
        .replace(/[A-Za-z]:[\\/]+VCPSystem/gi, '<VCP_ROOT>')
        .replace(/\/Users\/[^/\s"'`]+/g, '<HOME>')
        .replace(/\b[0-9a-f]{32,64}\b/gi, m => `${m.slice(0, 8)}…${m.slice(-4)}`)
        .replace(/tcr-\d{10,}-[0-9a-f-]+/gi, m => `${m.slice(0, 10)}…demo`);
}

function highlightJsonHtml(text) {
    const safe = escapeHtml(maskForDemo(text));
    return safe.replace(
        /(&quot;(?:\\.|[^&])*?&quot;)(\s*:)?|\b(true|false)\b|\b(null)\b|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g,
        (match, str, colon, boolVal, nullVal, numVal) => {
            if (str) {
                if (colon) return `<span class="j-key">${str}</span>${colon}`;
                return `<span class="j-str">${str}</span>`;
            }
            if (boolVal) return `<span class="j-bool">${boolVal}</span>`;
            if (nullVal) return `<span class="j-null">${nullVal}</span>`;
            if (numVal) return `<span class="j-num">${numVal}</span>`;
            return match;
        }
    );
}

function getCategories() {
    return Array.isArray(state.topicCategories) && state.topicCategories.length
        ? state.topicCategories
        : DEFAULT_CATEGORIES;
}

function getCategoryById(id) {
    return getCategories().find(c => c.id === id) || null;
}

function syncActiveAccent() {
    const active = (state.agents || []).find(a => a.name === state.activeAgent);
    const color = active?.accentColor || '';
    if (color) {
        document.documentElement.style.setProperty('--active-accent', color);
    } else {
        document.documentElement.style.removeProperty('--active-accent');
    }
}

async function copyText(text) {
    try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch { /* fallback below */ }
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
    } catch {
        return false;
    }
}

function switchTab(tab) {
    activeTab = tab;
    document.querySelectorAll('#tabBar .tab-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    ['topics', 'tcr', 'manage'].forEach(id => {
        const pane = $(`pane-${id}`);
        if (pane) pane.classList.toggle('active', id === tab);
    });
    if (tab !== 'manage') {
        syncActiveAccent();
        renderAgents();
    }
    if (tab === 'tcr' && !tcrState.loadedOnce) {
        void loadToolCalls();
    }
    if (tab === 'manage' && !editingAgentName && state.agents?.length) {
        editingAgentName = state.activeAgent || state.agents[0].name;
        renderEditor();
    }
    syncSoulAstroLoop();
}

function updateTabBadges() {
    const tc = $('tabTopicsCount');
    if (tc) {
        const activeCount = state.activeAgent
            ? (state.topics || []).filter(t => includeArchivedTopics || !t.archived).length
            : 0;
        tc.textContent = String(activeCount);
    }
    const rc = $('tabTcrCount');
    if (rc) {
        rc.textContent = tcrState.loadedOnce ? String((tcrState.records || []).length) : '·';
    }
    const dot = $('tabLiveDot');
    if (dot) {
        dot.style.display = tcrAutoRefresh ? 'inline-block' : 'none';
    }
}

function renderHealth() {
    const h = state.health;
    const el = $('healthDots');
    if (!h) {
        el.innerHTML = ['日记', '插件', 'V工程', '桥接', '心境'].map(label =>
            `<span class="health-pill"><span class="dot"></span>${label}</span>`
        ).join('');
        return;
    }
    const pfLabel = h.projectForge
        ? (h.projectForgeMode === 'gateway' ? '直连网关在线' : 'HumanTool 在线')
        : '未连通';
    const items = [
        ['日记', h.memoryApi, h.memoryApi ? '在线' : '未连通'],
        ['插件', h.humanTool, h.humanTool ? '在线' : '未连通'],
        ['V工程', h.projectForge, pfLabel],
        ['桥接', h.antigravityBridge, h.antigravityBridge ? '在线' : '未连通'],
        ['心境', h.agentSoul, h.agentSoul ? '共享库就绪' : '未发现本地库']
    ];
    el.innerHTML = items.map(([label, ok, statusText]) =>
        `<span class="health-pill" title="${label}: ${statusText}"><span class="dot ${ok ? 'ok' : 'err'}"></span>${label}</span>`
    ).join('');
}

function renderImportSelect() {
    const sel = $('importSelect');
    if (!sel) return;
    const existing = new Set((state.agents || []).map(a => a.name));
    const list = (state.importableVcpAgents || []);
    if (!list.length) {
        sel.innerHTML = '<option value="">未发现 VCP Agent/*.txt</option>';
        $('importBtn').disabled = true;
        return;
    }
    $('importBtn').disabled = false;
    sel.innerHTML = list.map(name => {
        const tag = existing.has(name) ? ' (已导入，重导将刷新人设)' : '';
        return `<option value="${escapeHtml(name)}">${escapeHtml(name)}${tag}</option>`;
    }).join('');
}

async function activateAgent(agentName, openNewConversation = false, opts = {}) {
    const { customTitle = '', customPrompt = '', categoryId = '', note = '' } = opts || {};
    showToast(`正在切换为 ${agentName} 并同步 OneRing...`, '', 0);
    try {
        const res = await app.callServerTool({
            name: 'vcp_studio_activate_agent',
            arguments: { agentName, includeOneRing: true }
        });
        const payload = res?.structuredContent;
        if (!payload || res?.isError) {
            showToast(res?.content?.[0]?.text || '切换失败', 'err');
            return;
        }
        state.activeAgent = payload.activeAgent;
        editingTopicId = null;
        confirmDeleteTopicId = null;
        syncActiveAccent();
        renderAgents();
        void loadTopicsForActive();
        void loadAgentSoulPreview(true);
        void loadOneRingPreview(true);
        if (tcrScope === 'agent') {
            void loadToolCalls();
        } else {
            renderToolCalls();
        }

        const oneRingHint = payload.oneRingError
            ? 'OneRing 离线'
            : `已同步 ${payload.oneRingCount} 条 OneRing${payload.hasMemo ? ' + 摘要' : ''}`;

        if (openNewConversation) {
            if (caps.message) {
                const titleLine = customTitle
                    ? `请在本话题开场后把本对话标题规范为「[${agentName}] ${customTitle}」，并以「${agentName}」的身份简短回应确认就位。`
                    : `请以「${agentName}」的身份简短回应一句打招呼，确认已就位。`;
                const opening = customPrompt ? customPrompt : titleLine;
                const sent = await app.sendMessage({
                    role: 'user',
                    content: [{
                        type: 'text',
                        text: `${payload.contextBlock}\n\n---\n${opening}`
                    }],
                    _meta: { 'com.google.antigravity/message': { target: 'new' } }
                });
                const newConvId = sent?._meta?.['com.google.antigravity/message']?.conversationId;
                if (newConvId) {
                    const regRes = await app.callServerTool({
                        name: 'vcp_studio_register_topic',
                        arguments: {
                            agentName,
                            conversationId: newConvId,
                            title: customTitle || `新话题 ${new Date().toTimeString().slice(0, 5)}`,
                            categoryId: categoryId || '',
                            note: note || '',
                            includeArchived: includeArchivedTopics
                        }
                    });
                    if (regRes?.structuredContent) {
                        state.topics = regRes.structuredContent.topics || state.topics;
                        state.topicCounts = regRes.structuredContent.countsByAgent || state.topicCounts;
                        renderAgents();
                        renderTopics();
                    }
                }
                showToast(`已为「${agentName}」新开话题并入库（${oneRingHint}）`, 'ok');
            } else {
                showToast(`已切换默认角色为「${agentName}」`, 'ok');
            }
            return;
        }

        if (caps.updateModelContext) {
            await app.updateModelContext({
                content: [{ type: 'text', text: payload.contextBlock }]
            });
            showToast(`已切换为「${agentName}」（${oneRingHint}）`, 'ok');
        } else {
            showToast(`已设为默认 Agent「${agentName}」`, 'ok');
        }
    } catch (err) {
        showToast(`切换出错: ${err?.message || err}`, 'err');
    }
}

function renderAgents() {
    syncActiveAccent();
    const listEl = $('agentList');
    const agents = state.agents || [];
    if (!agents.length) {
        listEl.innerHTML = '<div class="section"><div class="hint">暂无 Agent，请切到「⚙️ 管理」从 VCP 一键导入。</div></div>';
        return;
    }

    listEl.innerHTML = '';
    for (const a of agents) {
        const isActive = a.name === state.activeAgent;
        const countInfo = state.topicCounts?.[a.name] || { active: 0, archived: 0, total: 0 };
        const color = a.accentColor || '#3b82f6';
        const card = document.createElement('div');
        card.className = 'agent-card' + (isActive ? ' active' : '');
        card.style.setProperty('--card-accent', color);
        card.title = `点击切换到 ${a.name} 并加载她的话题与记忆`;

        const avatarHtml = a.avatarDataUri
            ? `<img src="${a.avatarDataUri}" alt="${escapeHtml(a.name)}" />`
            : `<span>${escapeHtml(a.name.slice(0, 1))}</span>`;

        card.innerHTML = `
          <div class="avatar-wrap">${avatarHtml}</div>
          <div class="agent-info">
            <div class="agent-name-row">
              <span class="agent-name">${escapeHtml(a.name)}</span>
              ${isActive ? '<span class="badge">当前</span>' : ''}
            </div>
            <div class="agent-title">${escapeHtml(a.title || 'VCP Agent')}</div>
            <div class="agent-chips">
              <span>话题 ${countInfo.active}</span>
              <span>·</span>
              <span>日记 ${(a.diaries || []).length}本</span>
              <span>·</span>
              <span>${a.passiveRecallEnabled !== false ? `召回 k=${a.passiveRecallK || a.defaultK || 5}` : '召回关'}</span>
            </div>
          </div>
          <div class="agent-actions">
            ${caps.message ? '<button class="btn xs" data-act="new" title="以该角色新开对话">+ 新对话</button>' : ''}
            <button class="btn xs ghost" data-act="edit" title="编辑该角色配置">⚙</button>
          </div>
        `;

        card.addEventListener('click', ev => {
            const btn = ev.target.closest('button[data-act]');
            if (btn) {
                ev.stopPropagation();
                const act = btn.dataset.act;
                if (act === 'new') void activateAgent(a.name, true);
                if (act === 'edit') {
                    editingAgentName = a.name;
                    confirmDeleteAgentName = null;
                    diaryFilter = '';
                    switchTab('manage');
                    renderEditor();
                }
                return;
            }
            void activateAgent(a.name, false);
        });
        listEl.appendChild(card);
    }
}

/* ---------- AgentSoul 8.0 Holographic Astrolabe Card ---------- */
function soulHexRgba(hex, alpha) {
    const clean = String(hex || '#f59e0b').replace('#', '');
    const n = parseInt(clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean, 16);
    if (!Number.isFinite(n)) return `rgba(245, 158, 11, ${alpha})`;
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function getSoulAstroItems() {
    const list = soulState.data?.affects?.astrolabe;
    return Array.isArray(list) ? list : [];
}

function soulValAt(item, hrs) {
    const init = Number(item?.initAtNow ?? item?.intensity) || 0;
    const hl = Math.max(0.5, Number(item?.halfLifeHours ?? item?.halfLifeH) || 6);
    return init * Math.pow(0.5, Math.max(0, Number(hrs) || 0) / hl);
}

function soulColorAt(item, idx = 0) {
    if (item?.color) return item.color;
    return ASTROLABE_PALETTE[idx % ASTROLABE_PALETTE.length];
}

function computeSoulTelemetry(items, hrs) {
    let sumW = 0, sumV = 0, sumA = 0, inv = 1, activeCount = 0, echoCount = 0;
    for (const a of items) {
        const wt = soulValAt(a, hrs);
        if (wt >= 0.30) activeCount += 1;
        else if (wt >= 0.10) echoCount += 1;
        sumW += wt;
        sumV += (Number(a.valence) || 0) * wt;
        sumA += (Number(a.arousal) || 0) * wt;
        inv *= 1 - wt;
    }
    return {
        vAvg: sumW > 0.001 ? sumV / sumW : 0,
        aAvg: sumW > 0.001 ? sumA / sumW : 0.3,
        energy: 1 - inv,
        activeCount,
        echoCount
    };
}

function stopSoulAstroLoop() {
    if (soulRafId) {
        cancelAnimationFrame(soulRafId);
        soulRafId = 0;
    }
    soulLastTs = 0;
}

function resizeSoulCanvas() {
    if (!soulCanvasEl || !soulStageEl) return;
    const rect = soulStageEl.getBoundingClientRect();
    const w = Math.max(200, Math.floor(rect.width));
    const h = Math.max(180, Math.floor(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const tw = Math.floor(w * dpr);
    const th = Math.floor(h * dpr);
    if (soulCanvasEl.width !== tw || soulCanvasEl.height !== th) {
        soulCanvasEl.width = tw;
        soulCanvasEl.height = th;
    }
}

function paintSoulAstrolabe() {
    if (!soulCanvasEl || !soulStageEl) return;
    resizeSoulCanvas();
    const ctx = soulCanvasEl.getContext('2d');
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = soulCanvasEl.width / dpr;
    const h = soulCanvasEl.height / dpr;
    if (w < 60 || h < 60) return;

    const items = getSoulAstroItems();
    const hrs = soulState.hours;
    const tRot = soulAnimTime;
    const cx = w * 0.5;
    const cy = h * 0.52;
    const maxR = Math.max(72, Math.min(w, h) * 0.44);
    const rInnerCore = maxR * 0.23;
    const r70 = maxR * 0.43;
    const rEcho = maxR * 0.70;
    const rFade = maxR * 0.90;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const bg = ctx.createRadialGradient(cx, cy, 4, cx, cy, Math.max(w, h) * 0.76);
    bg.addColorStop(0, 'rgba(30, 58, 138, 0.30)');
    bg.addColorStop(0.55, 'rgba(8, 14, 30, 0.90)');
    bg.addColorStop(1, '#050811');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    for (let i = 0; i < ASTRO_BG_STARS.length; i++) {
        const s = ASTRO_BG_STARS[i];
        const tw = 0.65 + 0.35 * Math.sin(tRot * s.tw + s.rx * 12);
        ctx.fillStyle = `rgba(226, 232, 240, ${(s.a * tw).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(s.rx * w, s.ry * h, s.r, 0, Math.PI * 2);
        ctx.fill();
    }

    ctx.strokeStyle = 'rgba(56, 189, 248, 0.16)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx - rFade, cy); ctx.lineTo(cx + rFade, cy);
    ctx.moveTo(cx, cy - rFade); ctx.lineTo(cx, cy + rFade);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
    ctx.beginPath(); ctx.arc(cx, cy, r70, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.26)';
    ctx.beginPath(); ctx.arc(cx, cy, rFade, 0, Math.PI * 2); ctx.stroke();

    ctx.save();
    ctx.setLineDash([3.5, 4]);
    ctx.strokeStyle = 'rgba(245, 158, 11, 0.45)';
    ctx.beginPath(); ctx.arc(cx, cy, rEcho, 0, Math.PI * 2); ctx.stroke();
    ctx.restore();

    ctx.font = '10px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(186, 230, 253, 0.36)';
    ctx.fillText('欢喜', cx + maxR * 0.48, cy - maxR * 0.40);
    ctx.fillText('温润', cx + maxR * 0.48, cy + maxR * 0.47);
    ctx.fillText('紧绷', cx - maxR * 0.48, cy - maxR * 0.40);
    ctx.fillText('低回', cx - maxR * 0.48, cy + maxR * 0.47);

    if (!items.length) {
        ctx.font = '12px sans-serif';
        ctx.fillStyle = 'rgba(148, 163, 184, 0.80)';
        ctx.fillText('此刻心境平和，暂无星点', cx, cy + 4);
        soulHitNodes = [];
        return;
    }

    const focusId = soulState.hoverId || soulState.focusId || items[0].id;
    const posAt = (a, t) => {
        const val = soulValAt(a, t);
        const norm = Math.max(0.02, Math.min(1, val));
        const r = rInnerCore + (1 - norm) * (rFade - rInnerCore);
        const ang = (Number(a.angle) || 0) + (1 - norm) * 0.42;
        return { x: cx + Math.cos(ang) * r, y: cy + Math.sin(ang) * r, r, ang, val };
    };
    const nodes = items.map((a, idx) => {
        const p = posAt(a, hrs);
        const breathe = p.ang + Math.sin(tRot * 0.32 + idx * 1.4) * 0.012;
        return {
            item: a,
            val: p.val,
            r: p.r,
            ang: p.ang,
            color: soulColorAt(a, idx),
            x: cx + Math.cos(breathe) * p.r,
            y: cy + Math.sin(breathe) * p.r
        };
    });

    // Future dashed spiral trail for focused node
    for (const n of nodes) {
        if (n.item.id !== focusId) continue;
        const hl = Math.max(0.5, Number(n.item.halfLifeHours ?? n.item.halfLifeH) || 6);
        const init = Number(n.item.initAtNow ?? n.item.intensity) || 0;
        const toFade = init > 0.10 ? hl * Math.log2(init / 0.10) : 0;
        const endT = Math.min(30, Math.max(24, toFade));
        ctx.save();
        ctx.setLineDash([2.5, 4]);
        ctx.strokeStyle = soulHexRgba(n.color, 0.48);
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        for (let s = 0; s <= 18; s++) {
            const pt = posAt(n.item, hrs + ((endT - hrs) * s) / 18);
            if (s === 0) ctx.moveTo(pt.x, pt.y);
            else ctx.lineTo(pt.x, pt.y);
        }
        ctx.stroke();
        ctx.restore();
    }

    // Constellation edges
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.20)';
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    for (let i = 0; i < nodes.length - 1; i++) {
        if (nodes[i].val < 0.08 || nodes[i + 1].val < 0.08) continue;
        ctx.moveTo(nodes[i].x, nodes[i].y);
        ctx.lineTo(nodes[i + 1].x, nodes[i + 1].y);
    }
    ctx.stroke();

    const leadColor = [...nodes].sort((a, b) => b.val - a.val)[0]?.color || '#f59e0b';
    const tel = computeSoulTelemetry(items, hrs);
    const centroidAt = (t) => {
        const c = computeSoulTelemetry(items, t);
        if (c.energy < 0.01) return { x: cx, y: cy, energy: 0 };
        const dx = c.vAvg * c.energy * rEcho * 0.80;
        const dy = -(c.aAvg - 0.45) * 1.5 * c.energy * rEcho * 0.80;
        const d = Math.hypot(dx, dy);
        const lim = rFade * 0.82;
        const k = d > lim ? lim / d : 1;
        return { x: cx + dx * k, y: cy + dy * k, energy: c.energy };
    };
    const cNow = centroidAt(hrs);
    if (cNow.energy >= 0.06) {
        ctx.save();
        ctx.setLineDash([2.5, 3.5]);
        ctx.strokeStyle = 'rgba(186, 230, 253, 0.36)';
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        for (let s = 0; s <= 18; s++) {
            const pt = centroidAt(hrs + ((24 - hrs) * s) / 18);
            if (s === 0) ctx.moveTo(pt.x, pt.y);
            else ctx.lineTo(pt.x, pt.y);
        }
        ctx.stroke();
        ctx.restore();
    }

    // Solar-corona core
    const pulse = 1 + 0.1 * Math.sin(tRot * 2.2);
    const cg = ctx.createRadialGradient(cx, cy, 1.5, cx, cy, 22 * pulse);
    cg.addColorStop(0, 'rgba(255,255,255,0.96)');
    cg.addColorStop(0.28, soulHexRgba(leadColor, 0.82));
    cg.addColorStop(0.62, soulHexRgba(leadColor, 0.16));
    cg.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = cg;
    ctx.beginPath(); ctx.arc(cx, cy, 22 * pulse, 0, Math.PI * 2); ctx.fill();

    for (const ring of [
        { r: 9.5, speed: 0.9, span: 1.7, color: 'rgba(255,255,255,0.80)' },
        { r: 14.5, speed: -0.6, span: 1.4, color: soulHexRgba(leadColor, 0.80) }
    ]) {
        ctx.save();
        ctx.translate(cx, cy);
        ctx.strokeStyle = ring.color;
        ctx.lineWidth = 1.25;
        ctx.lineCap = 'round';
        const b = tRot * ring.speed;
        for (let k = 0; k < 2; k++) {
            const start = b + k * Math.PI;
            ctx.beginPath(); ctx.arc(0, 0, ring.r, start, start + ring.span); ctx.stroke();
        }
        ctx.restore();
    }
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(cx, cy, 3.2, 0, Math.PI * 2); ctx.fill();

    // Centroid diamond reticle
    if (cNow.energy >= 0.06) {
        ctx.save();
        ctx.translate(cNow.x, cNow.y);
        ctx.fillStyle = '#fef08a';
        ctx.beginPath();
        ctx.moveTo(0, -3.5); ctx.lineTo(3.5, 0); ctx.lineTo(0, 3.5); ctx.lineTo(-3.5, 0);
        ctx.closePath(); ctx.fill();
        ctx.restore();
    }

    const hits = [];
    for (const n of nodes) {
        const isFocus = n.item.id === focusId;
        const alpha = n.val >= 0.30 ? 1 : n.val >= 0.10 ? 0.72 : 0.34;
        const rad = isFocus ? 5.2 : (n.val >= 0.30 ? 3.9 : 2.9);
        if (isFocus) {
            ctx.strokeStyle = soulHexRgba(n.color, 0.65);
            ctx.lineWidth = 1.2;
            ctx.beginPath(); ctx.arc(n.x, n.y, rad + 4.5, 0, Math.PI * 2); ctx.stroke();
        }
        const g = ctx.createRadialGradient(n.x, n.y, 0.5, n.x, n.y, rad * 3);
        g.addColorStop(0, soulHexRgba(n.color, 0.85 * alpha));
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(n.x, n.y, rad * 3, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = n.color;
        ctx.globalAlpha = alpha;
        ctx.beginPath(); ctx.arc(n.x, n.y, rad, 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = 1;
        if (isFocus) {
            ctx.fillStyle = '#fff';
            ctx.beginPath(); ctx.arc(n.x, n.y, 1.8, 0, Math.PI * 2); ctx.fill();
        }
        hits.push({ id: n.item.id, x: n.x, y: n.y, r: Math.max(13, rad + 8) });
    }
    soulHitNodes = hits;

    const focusedNode = nodes.find(n => n.item.id === focusId) || nodes[0];
    if (focusedNode) {
        const rawLabel = String(focusedNode.item.moodLabel || '');
        const short = rawLabel.length > 9 ? `${rawLabel.slice(0, 9)}…` : rawLabel;
        const badgeText = `${short} ${Math.round(focusedNode.val * 100)}%`;
        ctx.font = '10.5px sans-serif';
        const tw = ctx.measureText(badgeText).width + 12;
        const lx = Math.max(8, Math.min(w - tw - 8, focusedNode.x > cx ? focusedNode.x - tw - 10 : focusedNode.x + 10));
        const ly = Math.max(22, Math.min(h - 24, focusedNode.y - 9));
        ctx.fillStyle = 'rgba(9, 14, 28, 0.90)';
        ctx.strokeStyle = soulHexRgba(focusedNode.color, 0.82);
        ctx.lineWidth = 1;
        ctx.beginPath();
        if (typeof ctx.roundRect === 'function') ctx.roundRect(lx, ly, tw, 18, 6);
        else ctx.rect(lx, ly, tw, 18);
        ctx.fill(); ctx.stroke();
        ctx.fillStyle = '#f8fafc';
        ctx.textAlign = 'left';
        ctx.fillText(badgeText, lx + 6, ly + 12.5);
    }

    // Golden corner brackets & HUD telemetry
    const m = 7, len = 9;
    ctx.strokeStyle = 'rgba(245, 196, 105, 0.56)';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(m, m + len); ctx.lineTo(m, m); ctx.lineTo(m + len, m);
    ctx.moveTo(w - m - len, m); ctx.lineTo(w - m, m); ctx.lineTo(w - m, m + len);
    ctx.moveTo(m, h - m - len); ctx.lineTo(m, h - m); ctx.lineTo(m + len, h - m);
    ctx.moveTo(w - m - len, h - m); ctx.lineTo(w - m, h - m); ctx.lineTo(w - m, h - m - len);
    ctx.stroke();

    ctx.font = '10px monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(251, 191, 36, 0.90)';
    ctx.fillText(`AST-V8 // T+${hrs.toFixed(0)}H`, 14, 18);
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(186, 230, 253, 0.88)';
    ctx.fillText(`燃${tel.activeCount} 余${tel.echoCount}`, w - 14, 18);
}

function syncSoulSelectionUi() {
    const items = getSoulAstroItems();
    if (!items.length) return;
    const focusId = soulState.hoverId || soulState.focusId || items[0].id;
    const focused = items.find(a => a.id === focusId) || items[0];
    const color = soulColorAt(focused, items.indexOf(focused));

    for (const btn of soulTickBtns) {
        const hv = Number(btn.dataset.soulHour);
        btn.classList.toggle('is-active', Math.abs(soulState.hours - hv) < 0.25);
    }
    for (const [id, parts] of soulRowMap.entries()) {
        const item = items.find(x => x.id === id);
        if (!item) continue;
        const pct = Math.max(0, Math.min(100, Math.round(soulValAt(item, soulState.hours) * 100)));
        parts.row.classList.toggle('is-focused', id === focused.id);
        parts.fill.style.width = `${Math.max((Number(item.intensity) || 0) > 0 ? 3 : 0, pct)}%`;
        parts.pct.textContent = `${pct}%`;
    }
    if (soulReasonEl) {
        const pct = Math.round(soulValAt(focused, soulState.hours) * 100);
        const hl = Number(focused.halfLifeHours ?? focused.halfLifeH) || 6;
        const reason = maskForDemo(String(focused.reason || '').trim());
        soulReasonEl.style.setProperty('--focus-tone', color);
        soulReasonEl.textContent = reason
            ? `${focused.moodLabel} ${pct}%（t½ ${hl}h）· ${reason}`
            : `${focused.moodLabel} ${pct}%（t½ ${hl}h）`;
    }
}

function soulAstroStep(ts) {
    if (document.hidden || !state.activeAgent || activeTab !== 'topics' || soulState.collapsed || !soulCanvasEl || !getSoulAstroItems().length) {
        stopSoulAstroLoop();
        return;
    }
    if (!soulLastTs) soulLastTs = ts;
    soulAnimTime += Math.min(0.05, (ts - soulLastTs) / 1000);
    soulLastTs = ts;
    paintSoulAstrolabe();
    soulRafId = requestAnimationFrame(soulAstroStep);
}

function syncSoulAstroLoop() {
    stopSoulAstroLoop();
    const shouldShow = Boolean(state.activeAgent) && activeTab === 'topics' && !soulState.collapsed && Boolean(soulCanvasEl);
    if (!shouldShow) return;
    paintSoulAstrolabe();
    if (!document.hidden && getSoulAstroItems().length > 0) {
        soulRafId = requestAnimationFrame(soulAstroStep);
    }
}

async function openSoulManagerUrl(url) {
    if (!url) return;
    try {
        if (typeof app.openLink === 'function') {
            const r = await app.openLink({ url });
            if (!r?.isError) return;
        }
    } catch { /* fallback below */ }
    const ok = await copyText(url);
    showToast(ok ? '已复制 AgentSoul 管理端链接' : url, 'ok');
}

async function loadAgentSoulPreview(silent = false) {
    const agentName = state.activeAgent;
    if (!agentName) {
        stopSoulAstroLoop();
        soulState = { ...soulState, loadedFor: '', available: false, data: null, error: null, focusId: null, hoverId: null };
        renderAgentSoul();
        return;
    }
    if (!silent) {
        soulState.loading = true;
        renderAgentSoul();
    }
    try {
        const res = await app.callServerTool({
            name: 'vcp_studio_get_agentsoul',
            arguments: { agentName }
        });
        const p = res?.structuredContent;
        if (p) {
            soulState = {
                ...soulState,
                loading: false,
                loadedFor: agentName,
                available: Boolean(p.available),
                data: p,
                error: p.error || null,
                focusId: p.affects?.astrolabe?.[0]?.id || null,
                hoverId: null
            };
        } else {
            soulState = { ...soulState, loading: false, loadedFor: agentName };
        }
    } catch (err) {
        const msg = err?.message || String(err);
        soulState = {
            ...soulState,
            loading: false,
            loadedFor: agentName,
            available: false,
            data: null,
            error: msg.includes('Unknown tool') ? '重载 MCP 插件后即可显示 AgentSoul 星盘' : msg
        };
    }
    renderAgentSoul();
}

function renderAgentSoul() {
    const sec = $('agentSoulSection');
    if (!sec) return;
    stopSoulAstroLoop();
    soulCanvasEl = null;
    soulStageEl = null;
    soulReasonEl = null;
    soulRowMap.clear();
    soulTickBtns = [];

    if (!state.activeAgent) {
        sec.style.display = 'none';
        sec.innerHTML = '';
        return;
    }
    sec.style.display = 'flex';
    const d = soulState.data;
    const hint = d?.multimodal?.warmthHint || 'neutral';
    const hasStars = getSoulAstroItems().length > 0;
    const mmV = Number((Number(d?.multimodal?.valence) || 0).toFixed(2));
    const mmA = Number((Number(d?.multimodal?.arousal) || 0.3).toFixed(2));
    const fallbackQuad = hasStars
        ? (mmV >= 0 ? (mmA >= 0.45 ? '欢喜 · 激荡' : '温润 · 安宁') : (mmA >= 0.45 ? '紧绷 · 焦灼' : '低回 · 牵挂'))
        : '心境平和';
    const quadLabel = d?.paused
        ? '已暂停'
        : (d?.multimodal?.quadrantLabel || (d?.available ? fallbackQuad : ''));
    const managerUrl = d?.managerUrl || '';

    if (soulState.collapsed) {
        sec.innerHTML = `
          <div class="section-title">
            <span class="soul-head-left">
              <span class="soul-orb ${escapeHtml(hint)}"></span>
              <span>岁月有痕 · 心境</span>
              ${quadLabel ? `<span class="soul-quad-pill">${escapeHtml(quadLabel)}</span>` : ''}
            </span>
            <div class="row" style="gap:4px;">
              ${managerUrl ? '<button class="btn xs ghost" id="soulOpenBtn" title="打开 AgentSoul 管理端">↗</button>' : ''}
              <button class="btn xs ghost" id="soulToggleBtn">展开</button>
            </div>
          </div>
        `;
        if ($('soulOpenBtn')) $('soulOpenBtn').onclick = () => void openSoulManagerUrl(managerUrl);
        $('soulToggleBtn').onclick = () => {
            soulState.collapsed = false;
            renderAgentSoul();
            if (soulState.loadedFor !== state.activeAgent) void loadAgentSoulPreview();
        };
        return;
    }

    if (soulState.loading && !d) {
        sec.innerHTML = `
          <div class="section-title">
            <span class="soul-head-left"><span class="soul-orb"></span><span>岁月有痕 · 心境星盘</span></span>
            <button class="btn xs ghost" id="soulToggleBtn">收起</button>
          </div>
          <div class="hint">正在读取 AgentSoul 8.0 实时心境...</div>
        `;
        $('soulToggleBtn').onclick = () => { soulState.collapsed = true; renderAgentSoul(); };
        return;
    }

    if (!soulState.available || !d) {
        sec.innerHTML = `
          <div class="section-title">
            <span class="soul-head-left"><span class="soul-orb"></span><span>岁月有痕 · 心境星盘</span></span>
            <div class="row" style="gap:4px;">
              <button class="btn xs ghost" id="soulRefreshBtn" title="重试读取">↻</button>
              <button class="btn xs ghost" id="soulToggleBtn">收起</button>
            </div>
          </div>
          <div class="hint">${escapeHtml(soulState.error || '暂未连接到 AgentSoul 8.0')}</div>
        `;
        $('soulRefreshBtn').onclick = () => void loadAgentSoulPreview();
        $('soulToggleBtn').onclick = () => { soulState.collapsed = true; renderAgentSoul(); };
        return;
    }

    const items = getSoulAstroItems();
    const vVal = Number(d.multimodal?.valence ?? 0);
    const aVal = Number(d.multimodal?.arousal ?? 0.3);
    const threads = Array.isArray(d.threads) ? d.threads.slice(0, 3) : [];
    const threadsUrl = managerUrl ? managerUrl.replace(/tab=mood/, 'tab=threads') : '';

    sec.innerHTML = `
      <div class="section-title">
        <span class="soul-head-left">
          <span class="soul-orb ${escapeHtml(hint)}"></span>
          <span>岁月有痕</span>
          <span class="soul-quad-pill">${escapeHtml(quadLabel)}</span>
        </span>
        <div class="row" style="gap:3px;">
          ${managerUrl ? '<button class="btn xs ghost" id="soulOpenBtn" title="打开 AgentSoul 8.0 管理端">管理端 ↗</button>' : ''}
          <button class="btn xs ghost" id="soulRefreshBtn" title="刷新心境与星盘">↻</button>
          <button class="btn xs ghost" id="soulToggleBtn">收起</button>
        </div>
      </div>
      <div class="soul-stats">
        <span class="soul-stat-pill">暖意 ${vVal >= 0 ? '+' : ''}${vVal.toFixed(2)}</span>
        <span class="soul-stat-pill">起伏 ${aVal.toFixed(2)}</span>
        <span class="soul-stat-pill">认知 ${d.factsCount || 0}</span>
        <span class="soul-stat-pill">惦记 ${d.openThreadsCount || 0}</span>
        ${d.pendingPillsCount > 0 ? `<span class="soul-stat-pill pill-alert">药盒×${d.pendingPillsCount}</span>` : ''}
      </div>
      <div class="soul-astro-bar">
        <div class="soul-ticks" role="group" aria-label="星轨衰减预览">
          <button type="button" class="soul-tick-btn" data-soul-hour="0">此刻</button>
          <button type="button" class="soul-tick-btn" data-soul-hour="6">+6h</button>
          <button type="button" class="soul-tick-btn" data-soul-hour="12">+12h</button>
          <button type="button" class="soul-tick-btn" data-soul-hour="24">+24h</button>
        </div>
        <span class="section-title-sub">轮次 ${d.turnCount || 0}</span>
      </div>
      <div class="soul-canvas-stage" id="soulCanvasStage">
        <canvas id="soulAstroCanvas"></canvas>
      </div>
      ${items.length ? '<div class="soul-reason-bar" id="soulReasonBar"></div><div class="soul-affect-list" id="soulAffectList"></div>' : ''}
      ${threads.length ? `
        <div class="soul-threads-mini">
          ${threads.map(t => `
            <div class="soul-thread-row" data-soul-thread-open="1" title="在管理端查看未完事项">
              <span class="soul-thread-kind">${escapeHtml(THREAD_KIND_LABELS[t.kind] || '惦记')}</span>
              <span class="soul-thread-title">${escapeHtml(maskForDemo(t.title || t.summary || ''))}</span>
            </div>
          `).join('')}
        </div>
      ` : ''}
    `;

    if ($('soulOpenBtn')) $('soulOpenBtn').onclick = () => void openSoulManagerUrl(managerUrl);
    $('soulRefreshBtn').onclick = () => void loadAgentSoulPreview();
    $('soulToggleBtn').onclick = () => { soulState.collapsed = true; renderAgentSoul(); };

    soulTickBtns = Array.from(sec.querySelectorAll('.soul-tick-btn'));
    for (const btn of soulTickBtns) {
        btn.onclick = () => {
            soulState.hours = Number(btn.dataset.soulHour) || 0;
            syncSoulSelectionUi();
            paintSoulAstrolabe();
        };
    }

    soulCanvasEl = $('soulAstroCanvas');
    soulStageEl = $('soulCanvasStage');
    soulReasonEl = $('soulReasonBar');

    if (soulCanvasEl) {
        const hitTest = (ev) => {
            const rect = soulCanvasEl.getBoundingClientRect();
            const mx = ev.clientX - rect.left;
            const my = ev.clientY - rect.top;
            let best = null, bestD = Infinity;
            for (const h of soulHitNodes) {
                const dist = Math.hypot(mx - h.x, my - h.y);
                if (dist <= h.r && dist < bestD) { best = h.id; bestD = dist; }
            }
            return best;
        };
        soulCanvasEl.addEventListener('pointermove', ev => {
            const hit = hitTest(ev);
            if (hit !== soulState.hoverId) {
                soulState.hoverId = hit;
                syncSoulSelectionUi();
                paintSoulAstrolabe();
            }
        });
        soulCanvasEl.addEventListener('pointerleave', () => {
            if (soulState.hoverId !== null) {
                soulState.hoverId = null;
                syncSoulSelectionUi();
                paintSoulAstrolabe();
            }
        });
        soulCanvasEl.addEventListener('click', ev => {
            const hit = hitTest(ev);
            if (hit) {
                soulState.focusId = hit;
                syncSoulSelectionUi();
                paintSoulAstrolabe();
            }
        });
    }

    const listEl = $('soulAffectList');
    if (listEl && items.length) {
        items.forEach((item, idx) => {
            const color = soulColorAt(item, idx);
            const row = document.createElement('div');
            row.className = 'soul-affect-row';
            row.innerHTML = `
              <span class="soul-affect-dot" style="background:${escapeHtml(color)};"></span>
              <span class="soul-affect-label">${escapeHtml(item.moodLabel)}</span>
              <span class="soul-affect-track"><span class="soul-affect-fill" style="background:${escapeHtml(color)};"></span></span>
              <span class="soul-affect-pct">0%</span>
            `;
            row.addEventListener('pointerenter', () => {
                soulState.hoverId = item.id;
                syncSoulSelectionUi();
                paintSoulAstrolabe();
            });
            row.addEventListener('pointerleave', () => {
                soulState.hoverId = null;
                syncSoulSelectionUi();
                paintSoulAstrolabe();
            });
            row.addEventListener('click', () => {
                soulState.focusId = item.id;
                syncSoulSelectionUi();
                paintSoulAstrolabe();
            });
            listEl.appendChild(row);
            soulRowMap.set(item.id, {
                row,
                fill: row.querySelector('.soul-affect-fill'),
                pct: row.querySelector('.soul-affect-pct')
            });
        });
    }

    sec.querySelectorAll('[data-soul-thread-open]').forEach(el => {
        el.addEventListener('click', () => void openSoulManagerUrl(threadsUrl || managerUrl));
    });

    syncSoulSelectionUi();
    syncSoulAstroLoop();
}

/* ---------- OneRing Cross-Client Quick-Peek ---------- */
async function loadOneRingPreview(silent = false) {
    const agentName = state.activeAgent;
    if (!agentName) {
        oneRingState = { ...oneRingState, loadedFor: '', messages: [], memo: '', error: null };
        renderOneRing();
        return;
    }
    const agent = (state.agents || []).find(a => a.name === agentName);
    if (agent && agent.oneRingEnabled === false) {
        oneRingState = { ...oneRingState, loadedFor: agentName, available: false, messages: [], memo: '', error: '当前角色未启用 OneRing' };
        renderOneRing();
        return;
    }
    if (!silent) {
        oneRingState.loading = true;
        renderOneRing();
    }
    try {
        const res = await app.callServerTool({
            name: 'vcp_studio_get_onering',
            arguments: { agentName, limit: 4 }
        });
        const p = res?.structuredContent;
        if (p) {
            oneRingState = {
                ...oneRingState,
                loading: false,
                loadedFor: agentName,
                available: p.available !== false,
                memo: p.memo || '',
                messages: Array.isArray(p.messages) ? p.messages : [],
                error: p.error || null
            };
        } else {
            oneRingState = { ...oneRingState, loading: false, loadedFor: agentName };
        }
    } catch (err) {
        const msg = err?.message || String(err);
        oneRingState = {
            ...oneRingState,
            loading: false,
            loadedFor: agentName,
            available: false,
            error: msg.includes('Unknown tool') ? '重载插件后即可预览 OneRing 跨端流水' : msg
        };
    }
    renderOneRing();
}

function renderOneRing() {
    const sec = $('oneRingSection');
    if (!sec) return;
    if (!state.activeAgent) {
        sec.style.display = 'none';
        sec.innerHTML = '';
        return;
    }
    sec.style.display = 'flex';
    const msgs = oneRingState.messages || [];
    const countText = oneRingState.loadedFor === state.activeAgent ? `(${msgs.length})` : '';

    if (oneRingState.collapsed) {
        sec.innerHTML = `
          <div class="section-title">
            <span>⚡ OneRing 跨端流水 <span class="section-title-sub">${escapeHtml(countText)}</span></span>
            <button class="btn xs ghost" id="orToggleBtn">展开</button>
          </div>
        `;
        $('orToggleBtn').onclick = () => {
            oneRingState.collapsed = false;
            renderOneRing();
            if (oneRingState.loadedFor !== state.activeAgent) void loadOneRingPreview();
        };
        return;
    }

    let bodyHtml = '';
    if (oneRingState.loading) {
        bodyHtml = '<div class="hint">正在读取 VCPChat ↔ Antigravity 跨端流水...</div>';
    } else if (oneRingState.error) {
        bodyHtml = `<div class="hint">${escapeHtml(oneRingState.error)}</div>`;
    } else if (!msgs.length && !oneRingState.memo) {
        bodyHtml = '<div class="hint">暂无近期跨端流水记录。对话结束后将自动同步到 OneRing。</div>';
    } else {
        bodyHtml = [
            oneRingState.memo ? `<div class="onering-memo"><strong>摘要：</strong>${escapeHtml(maskForDemo(oneRingState.memo))}</div>` : '',
            msgs.length ? `<div class="onering-list">${msgs.map(m => {
                const src = m.source || 'VCP';
                const isAgy = src.toLowerCase().includes('antigravity');
                const ts = m.timestamp ? String(m.timestamp).slice(5, 16).replace('T', ' ') : '';
                return `
                  <div class="onering-row">
                    <div class="onering-meta">
                      <span class="row" style="gap:4px;">
                        <span class="tcr-tag${isAgy ? ' src-agy' : ''}">${escapeHtml(src)}</span>
                        <span>${escapeHtml(m.sender || m.role)}</span>
                      </span>
                      <span style="font-family:var(--mono);">${escapeHtml(ts)}</span>
                    </div>
                    <div class="onering-text">${escapeHtml(maskForDemo(m.content || '(空)'))}</div>
                  </div>
                `;
            }).join('')}</div>` : ''
        ].join('');
    }

    sec.innerHTML = `
      <div class="section-title">
        <span>⚡ OneRing 跨端流水 <span class="section-title-sub">${escapeHtml(countText)}</span></span>
        <div class="row" style="gap:4px;">
          <button class="btn xs ghost" id="orRefreshBtn" title="刷新跨端流水">↻</button>
          <button class="btn xs ghost" id="orToggleBtn">收起</button>
        </div>
      </div>
      ${bodyHtml}
    `;
    $('orRefreshBtn').onclick = () => void loadOneRingPreview();
    $('orToggleBtn').onclick = () => {
        oneRingState.collapsed = true;
        renderOneRing();
    };
}

/* ---------- Topics (with local list-only re-render fix!) ---------- */
async function loadTopicsForActive() {
    if (!state.activeAgent) {
        state.topics = [];
        renderTopics();
        return;
    }
    try {
        const res = await app.callServerTool({
            name: 'vcp_studio_list_topics',
            arguments: { agentName: state.activeAgent, includeArchived: includeArchivedTopics }
        });
        const p = res?.structuredContent;
        if (p) {
            state.topicsAvailable = true;
            state.liveSyncAvailable = Boolean(p.liveSyncAvailable);
            if (Array.isArray(p.categories) && p.categories.length) state.topicCategories = p.categories;
            if (p.countsByAgent) state.topicCounts = p.countsByAgent;
            state.topicsError = p.error || null;
            state.topics = Array.isArray(p.topics) ? p.topics : [];
            renderAgents();
            renderTopics();
        }
    } catch (err) {
        state.topicsError = err?.message || '读取话题失败';
        renderTopics();
    }
}

function getFilteredTopics() {
    const q = topicSearchQuery.trim().toLowerCase();
    return (state.topics || [])
        .filter(t => includeArchivedTopics || !t.archived)
        .filter(t => {
            if (topicFilterCat === 'pinned') return Boolean(t.pinned);
            if (topicFilterCat !== 'all') return t.categoryId === topicFilterCat;
            return true;
        })
        .filter(t => {
            if (!q) return true;
            return String(t.title || '').toLowerCase().includes(q)
                || String(t.note || '').toLowerCase().includes(q)
                || String(t.lastUserInput || '').toLowerCase().includes(q);
        })
        .sort((a, b) => {
            if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
            return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
        });
}

function buildTopicListHtml(agentName, filtered) {
    const cats = getCategories();
    const catOptionsHtml = (selectedId = '') => [
        `<option value="">无路标</option>`,
        ...cats.map(c => `<option value="${escapeHtml(c.id)}"${selectedId === c.id ? ' selected' : ''}>${escapeHtml(c.name)}</option>`)
    ].join('');

    if (!filtered.length) {
        return `<div class="hint">当前筛选条件下暂无「${escapeHtml(agentName)}」的话题。新建对话后会自动入库，也可点「同步左栏」导入历史话题。</div>`;
    }

    return filtered.map(t => {
        const cat = getCategoryById(t.categoryId);
        const borderColor = cat ? cat.color : 'var(--border)';
        const timeStr = t.updatedAt ? String(t.updatedAt).slice(5, 16).replace('T', ' ') : '';
        const shortId = demoMaskMode ? 'demo-id' : String(t.id || '').slice(0, 8);
        const isEditing = editingTopicId === t.id;
        const isConfirmDel = confirmDeleteTopicId === t.id;

        const editBlock = isEditing ? `
          <div class="topic-edit-box">
            <input class="input" data-edit-title="${escapeHtml(t.id)}" value="${escapeHtml(t.title)}" placeholder="话题标题（自动带 [${escapeHtml(agentName)}] 前缀）" />
            <div class="row">
              <select data-edit-cat="${escapeHtml(t.id)}" style="width:112px;flex-shrink:0;">
                ${catOptionsHtml(t.categoryId || '')}
              </select>
              <input class="input" data-edit-note="${escapeHtml(t.id)}" value="${escapeHtml(t.note || '')}" placeholder="一句话备注（可选）" />
            </div>
            <div class="row" style="justify-content:flex-end;">
              <button class="btn xs" data-topic-act="cancelEdit" data-id="${escapeHtml(t.id)}">取消</button>
              <button class="btn primary xs" data-topic-act="saveEdit" data-id="${escapeHtml(t.id)}">保存</button>
            </div>
          </div>
        ` : `
          <div class="topic-head">
            <span class="topic-title">${t.pinned ? '📌 ' : ''}${escapeHtml(maskForDemo(t.title))}${t.deleteProtected ? ' 🔒' : ''}${t.archived ? ' [已归档]' : ''}</span>
            <span class="topic-time">${escapeHtml(timeStr)}</span>
          </div>
          <div class="topic-meta">
            ${cat ? `<span class="row" style="gap:4px;"><span class="cat-dot" style="background:${escapeHtml(cat.color)};"></span>${escapeHtml(cat.name)}</span>` : '<span>未分类</span>'}
            <span>·</span>
            <span style="font-family:var(--mono);">${escapeHtml(shortId)}</span>
            ${t.leftSynced === false ? '<span class="topic-tag unsynced" title="本地已改，待同步到左侧栏">待同步左栏</span>' : ''}
          </div>
          ${t.note ? `<div class="topic-note">${escapeHtml(maskForDemo(t.note))}</div>` : (t.lastUserInput ? `<div class="hint">最近：${escapeHtml(maskForDemo(t.lastUserInput))}</div>` : '')}
        `;

        return `
          <div class="topic-item${t.archived ? ' archived' : ''}" style="border-left-color:${escapeHtml(borderColor)};">
            ${editBlock}
            <div class="topic-ops">
              <button class="btn xs" data-topic-act="copyTitle" data-id="${escapeHtml(t.id)}" title="复制完整标题，去左栏快速定位">复制</button>
              <button class="btn xs" data-topic-act="edit" data-id="${escapeHtml(t.id)}">编辑</button>
              <button class="btn xs" data-topic-act="pin" data-id="${escapeHtml(t.id)}" data-val="${t.pinned ? '0' : '1'}">${t.pinned ? '取消置顶' : '置顶'}</button>
              <button class="btn xs" data-topic-act="lock" data-id="${escapeHtml(t.id)}" data-val="${t.deleteProtected ? '0' : '1'}">${t.deleteProtected ? '解锁' : '防误删'}</button>
              <button class="btn xs" data-topic-act="archive" data-id="${escapeHtml(t.id)}" data-val="${t.archived ? '0' : '1'}">${t.archived ? '恢复' : '归档'}</button>
              ${caps.message ? `<button class="btn xs" data-topic-act="jump" data-id="${escapeHtml(t.id)}" title="在当前对话生成直达链接">直达</button>` : ''}
              <span class="spacer"></span>
              <button class="btn danger xs" data-topic-act="delete" data-id="${escapeHtml(t.id)}">${isConfirmDel ? '确认删除？' : '删除'}</button>
            </div>
          </div>
        `;
    }).join('');
}

function renderTopicListOnly() {
    const listEl = $('topicList');
    const countEl = $('topicsHeaderCount');
    if (!listEl || !state.activeAgent) return;
    const filtered = getFilteredTopics();
    listEl.innerHTML = buildTopicListHtml(state.activeAgent, filtered);
    if (countEl) countEl.textContent = `(${filtered.length})`;
    updateTabBadges();
}

function renderTopics() {
    const sec = $('topicsSection');
    const emptyHint = $('topicsEmptyHint');
    if (!state.activeAgent) {
        sec.style.display = 'none';
        sec.innerHTML = '';
        if (emptyHint) emptyHint.style.display = 'flex';
        updateTabBadges();
        return;
    }
    if (emptyHint) emptyHint.style.display = 'none';
    sec.style.display = 'flex';
    const agentName = state.activeAgent;
    const cats = getCategories();
    const filtered = getFilteredTopics();

    const pillsHtml = [
        `<button class="pill${topicFilterCat === 'all' ? ' active' : ''}" data-filter-cat="all">全部</button>`,
        `<button class="pill${topicFilterCat === 'pinned' ? ' active' : ''}" data-filter-cat="pinned">📌 置顶</button>`,
        ...cats.map(c =>
            `<button class="pill${topicFilterCat === c.id ? ' active' : ''}" data-filter-cat="${escapeHtml(c.id)}">` +
            `<span class="cat-dot" style="background:${escapeHtml(c.color)};"></span>${escapeHtml(c.name)}</button>`
        )
    ].join('');

    const catOptionsHtml = (selectedId = '') => [
        `<option value="">无路标</option>`,
        ...cats.map(c => `<option value="${escapeHtml(c.id)}"${selectedId === c.id ? ' selected' : ''}>${escapeHtml(c.name)}</option>`)
    ].join('');

    sec.innerHTML = `
      <div class="section-title">
        <span>「${escapeHtml(agentName)}」话题台账 <span class="section-title-sub" id="topicsHeaderCount">(${filtered.length})</span></span>
        <div class="row" style="gap:4px;">
          <label style="font-size:10.5px;font-weight:400;display:flex;align-items:center;gap:3px;cursor:pointer;color:var(--fg-2);">
            <input type="checkbox" id="showArchivedCb" ${includeArchivedTopics ? 'checked' : ''} style="margin:0;accent-color:var(--active-accent);" />归档
          </label>
          ${caps.message ? '<button class="btn xs" id="writeDiaryNowBtn" title="让当前对话立刻沉淀 VCP 日记">📝 沉淀</button>' : ''}
          ${caps.message ? '<button class="btn xs" id="syncLeftTopicsBtn" title="补齐左栏 [Agent名] 前缀并同步入库">同步左栏</button>' : ''}
          <button class="btn xs ghost" id="refreshTopicsBtn" title="刷新话题列表">↻</button>
        </div>
      </div>
      <div class="row">
        <select id="newTopicCat" style="width:90px;flex-shrink:0;" title="为新话题选择路标分类">
          ${catOptionsHtml('project')}
        </select>
        <input class="input" id="newTopicTitle" placeholder="新话题标题（留空自动命名）" ${caps.message || state.liveSyncAvailable ? '' : 'disabled'} />
        <button class="btn primary sm" id="createTopicBtn" style="flex-shrink:0;" ${caps.message || state.liveSyncAvailable ? '' : 'disabled'}>+ 新建</button>
      </div>
      <input class="input" id="topicSearchInput" placeholder="搜索话题标题或备注..." value="${escapeHtml(topicSearchQuery)}" />
      <div class="filter-pills" id="topicFilterPills">${pillsHtml}</div>
      <div class="topic-list" id="topicList">${buildTopicListHtml(agentName, filtered)}</div>
    `;

    updateTabBadges();

    $('showArchivedCb').onchange = e => {
        includeArchivedTopics = e.target.checked;
        void loadTopicsForActive();
    };
    $('refreshTopicsBtn').onclick = () => void loadTopicsForActive();
    if ($('writeDiaryNowBtn')) {
        $('writeDiaryNowBtn').onclick = async () => {
            showToast('已向当前对话发送沉淀日记指令...');
            try {
                await app.sendMessage({
                    role: 'user',
                    content: [{
                        type: 'text',
                        text: `请把本段对话中已完成的重要结论、改动或认知结晶整理成一篇高信息密度日记，调用 vcp_diary_write(agentName="${agentName}", ...) 落盘保存。`
                    }]
                });
                showToast('已触发本轮日记沉淀指令', 'ok');
            } catch (err) {
                showToast(`触发失败: ${err?.message || err}`, 'err');
            }
        };
    }
    if ($('syncLeftTopicsBtn')) {
        $('syncLeftTopicsBtn').onclick = async () => {
            showToast('已向当前对话发起左栏前缀同步请求...');
            try {
                await app.sendMessage({
                    role: 'user',
                    content: [{
                        type: 'text',
                        text: `请用内置 conversations 技能对照本地 topics.json 与左栏会话：把所有已归属 VCP Agent（含「${agentName}」及其他已登记角色）但左栏缺少 [Agent名] 前缀的对话补齐前缀与标签，并调用 vcp_topics(action="sync") 回写到本地话题库。`
                    }]
                });
                showToast('同步指令已发往当前对话，完成后点刷新即可', 'ok');
            } catch (err) {
                showToast(`同步请求失败: ${err?.message || err}`, 'err');
            }
        };
    }
    // Local list-only re-render preserves #newTopicTitle and IME focus!
    $('topicSearchInput').oninput = e => {
        topicSearchQuery = e.target.value;
        renderTopicListOnly();
    };
    $('topicFilterPills').onclick = e => {
        const btn = e.target.closest('button[data-filter-cat]');
        if (!btn) return;
        topicFilterCat = btn.dataset.filterCat;
        $('topicFilterPills').querySelectorAll('.pill').forEach(p => {
            p.classList.toggle('active', p.dataset.filterCat === topicFilterCat);
        });
        renderTopicListOnly();
    };
    $('createTopicBtn').onclick = async () => {
        const title = $('newTopicTitle').value.trim();
        const categoryId = $('newTopicCat').value;
        if (state.liveSyncAvailable) {
            showToast(`正在为「${agentName}」新建话题...`, '', 0);
            try {
                const res = await app.callServerTool({
                    name: 'vcp_studio_create_topic',
                    arguments: { agentName, title, categoryId }
                });
                const p = res?.structuredContent;
                if (p && !res?.isError) {
                    state.topics = Array.isArray(p.topics) ? p.topics : [];
                    state.topicCounts = p.countsByAgent || state.topicCounts;
                    renderAgents();
                    renderTopics();
                    showToast(`已新建话题「${p.created?.title || title || '新话题'}」`, 'ok');
                } else {
                    showToast(res?.content?.[0]?.text || '新建话题失败', 'err');
                }
            } catch (err) {
                showToast(`新建话题失败: ${err?.message || err}`, 'err');
            }
            return;
        }
        await activateAgent(agentName, true, { customTitle: title, categoryId });
    };

    $('topicList').onclick = async e => {
        const btn = e.target.closest('button[data-topic-act]');
        if (!btn) return;
        const act = btn.dataset.topicAct;
        const id = btn.dataset.id;
        const topic = (state.topics || []).find(t => t.id === id);

        if (act === 'copyTitle') {
            if (!topic) return;
            const ok = await copyText(topic.title);
            showToast(ok ? `已复制「${topic.title}」` : `标题：${topic.title}`, ok ? 'ok' : '');
            return;
        }
        if (act === 'jump') {
            if (!topic || !caps.message) return;
            await app.sendMessage({
                role: 'user',
                content: [{
                    type: 'text',
                    text: `请直接输出这条可点击跳转链接（不要多解释）：[${topic.title}](conversation://${topic.id})`
                }]
            });
            showToast(`已生成「${topic.title}」直达链接`, 'ok');
            return;
        }
        if (act === 'edit') {
            editingTopicId = id;
            confirmDeleteTopicId = null;
            renderTopicListOnly();
            const inp = sec.querySelector(`input[data-edit-title="${id}"]`);
            if (inp) { inp.focus(); inp.select(); }
            return;
        }
        if (act === 'cancelEdit') {
            editingTopicId = null;
            renderTopicListOnly();
            return;
        }
        if (act === 'saveEdit') {
            const titleInp = sec.querySelector(`input[data-edit-title="${id}"]`);
            const catSel = sec.querySelector(`select[data-edit-cat="${id}"]`);
            const noteInp = sec.querySelector(`input[data-edit-note="${id}"]`);
            const newTitle = titleInp ? titleInp.value.trim() : '';
            const categoryId = catSel ? catSel.value : '';
            const note = noteInp ? noteInp.value.trim() : '';
            editingTopicId = null;
            const res = await app.callServerTool({
                name: 'vcp_studio_update_topic',
                arguments: {
                    agentName,
                    conversationId: id,
                    title: newTitle || undefined,
                    categoryId,
                    note,
                    includeArchived: includeArchivedTopics
                }
            });
            if (res?.structuredContent) {
                state.topics = res.structuredContent.topics || [];
                state.topicCounts = res.structuredContent.countsByAgent || state.topicCounts;
                renderAgents();
                renderTopicListOnly();
                showToast('话题信息已更新', 'ok');
            }
            return;
        }
        if (act === 'pin') {
            const pinned = btn.dataset.val === '1';
            const res = await app.callServerTool({
                name: 'vcp_studio_update_topic',
                arguments: { agentName, conversationId: id, pinned, includeArchived: includeArchivedTopics }
            });
            if (res?.structuredContent) {
                state.topics = res.structuredContent.topics || [];
                renderTopicListOnly();
                showToast(pinned ? '已置顶话题' : '已取消置顶', 'ok');
            }
            return;
        }
        if (act === 'lock') {
            const deleteProtected = btn.dataset.val === '1';
            const res = await app.callServerTool({
                name: 'vcp_studio_update_topic',
                arguments: { agentName, conversationId: id, deleteProtected, includeArchived: includeArchivedTopics }
            });
            if (res?.structuredContent) {
                state.topics = res.structuredContent.topics || [];
                renderTopicListOnly();
                showToast(deleteProtected ? '已开启防误删保护 🔒' : '已解除防误删保护', 'ok');
            }
            return;
        }
        if (act === 'archive') {
            const archived = btn.dataset.val === '1';
            const res = await app.callServerTool({
                name: 'vcp_studio_update_topic',
                arguments: { agentName, conversationId: id, archived, includeArchived: includeArchivedTopics }
            });
            if (res?.structuredContent) {
                state.topics = res.structuredContent.topics || [];
                state.topicCounts = res.structuredContent.countsByAgent || state.topicCounts;
                renderAgents();
                renderTopicListOnly();
                showToast(archived ? '已归档话题' : '已恢复话题', 'ok');
            }
            return;
        }
        if (act === 'delete') {
            if (topic?.deleteProtected) {
                showToast(`🔒「${topic.title}」已防误删保护，请先解锁`, 'err');
                return;
            }
            if (confirmDeleteTopicId !== id) {
                confirmDeleteTopicId = id;
                renderTopicListOnly();
                return;
            }
            confirmDeleteTopicId = null;
            const res = await app.callServerTool({
                name: 'vcp_studio_delete_topic',
                arguments: { agentName, conversationId: id, includeArchived: includeArchivedTopics }
            });
            if (res?.isError) {
                showToast(res?.content?.[0]?.text || '删除被拦截', 'err');
                return;
            }
            if (res?.structuredContent) {
                state.topics = res.structuredContent.topics || [];
                state.topicCounts = res.structuredContent.countsByAgent || state.topicCounts;
                renderAgents();
                renderTopicListOnly();
                showToast('已从本地话题库移除', 'ok');
            }
        }
    };
}

/* ---------- Live Tool Call Feed (TCR) ---------- */
function setTcrAutoRefresh(enabled) {
    tcrAutoRefresh = Boolean(enabled);
    if (tcrTimerId) {
        clearInterval(tcrTimerId);
        tcrTimerId = null;
    }
    if (tcrAutoRefresh) {
        tcrTimerId = setInterval(() => {
            if (!tcrState.loading) {
                void loadToolCalls(true);
            }
        }, 5000);
    }
    updateTabBadges();
}

async function loadToolCalls(silent = false) {
    const reqId = ++tcrRequestSeq;
    if (tcrScope === 'agent' && !state.activeAgent) {
        tcrScope = 'all';
    }
    if (!silent) {
        tcrState.loading = true;
        renderToolCalls();
    }
    try {
        const res = await app.callServerTool({
            name: 'vcp_studio_list_tool_calls',
            arguments: {
                scope: tcrScope,
                agentName: state.activeAgent || '',
                includeOneRing: tcrIncludeOneRing,
                status: tcrStatus,
                search: tcrSearch.trim(),
                limit: 25
            }
        });
        if (reqId !== tcrRequestSeq) return;
        const p = res?.structuredContent;
        if (p && Array.isArray(p.records)) {
            tcrState = {
                available: p.available !== false,
                loading: false,
                loadedOnce: true,
                total: Number(p.total) || p.records.length,
                fetchedAt: p.fetchedAt || '',
                error: p.error || null,
                records: p.records
            };
        } else if (res?.isError) {
            tcrState = {
                ...tcrState,
                available: false,
                loading: false,
                loadedOnce: true,
                error: res?.content?.[0]?.text || '读取工具调用记录失败'
            };
        } else {
            tcrState = { ...tcrState, loading: false, loadedOnce: true };
        }
    } catch (err) {
        if (reqId !== tcrRequestSeq) return;
        const msg = err?.message || String(err);
        tcrState = {
            ...tcrState,
            available: false,
            loading: false,
            loadedOnce: true,
            error: msg.includes('Unknown tool')
                ? '后端尚未加载工具实况接口，请在 Plugins Manager 重载一次 vcp-agent-studio。'
                : msg
        };
    }
    renderToolCalls();
}

async function toggleToolCallDetail(id) {
    if (!id) return;
    if (tcrExpandedIds.has(id)) {
        tcrExpandedIds.delete(id);
        renderToolCalls();
        return;
    }
    tcrExpandedIds.add(id);
    if (tcrDetails.has(id) || tcrLoadingDetailIds.has(id)) {
        renderToolCalls();
        return;
    }
    tcrLoadingDetailIds.add(id);
    renderToolCalls();
    try {
        const res = await app.callServerTool({
            name: 'vcp_studio_get_tool_call_detail',
            arguments: { id }
        });
        const rec = res?.structuredContent?.record;
        if (rec) {
            if (tcrDetails.size >= 50) {
                const oldestKey = tcrDetails.keys().next().value;
                if (oldestKey) tcrDetails.delete(oldestKey);
            }
            tcrDetails.set(id, rec);
        } else {
            tcrDetails.set(id, { error: res?.content?.[0]?.text || '未获取到调用详情' });
        }
    } catch (err) {
        tcrDetails.set(id, { error: err?.message || '获取详情失败' });
    } finally {
        tcrLoadingDetailIds.delete(id);
        renderToolCalls();
    }
}

function renderToolCalls() {
    const sec = $('toolCallsSection');
    if (!sec) return;
    if (tcrScope === 'agent' && !state.activeAgent) {
        tcrScope = 'all';
    }

    const records = Array.isArray(tcrState.records) ? tcrState.records : [];
    const countLabel = tcrState.loadedOnce
        ? `${records.length} / ${tcrState.total}`
        : '';

    const scopePills = [
        `<button class="pill${tcrScope === 'all' ? ' active' : ''}" data-tcr-scope="all">全部</button>`,
        `<button class="pill${tcrScope === 'antigravity' ? ' active' : ''}" data-tcr-scope="antigravity">仅反重力</button>`,
        state.activeAgent
            ? `<button class="pill${tcrScope === 'agent' ? ' active' : ''}" data-tcr-scope="agent">仅 ${escapeHtml(state.activeAgent)}</button>`
            : ''
    ].filter(Boolean).join('');

    const statusPills = [
        `<button class="pill${tcrStatus === 'all' ? ' active' : ''}" data-tcr-status="all">全状态</button>`,
        `<button class="pill${tcrStatus === 'success' ? ' active' : ''}" data-tcr-status="success">✓ 成功</button>`,
        `<button class="pill${tcrStatus === 'failure' ? ' active' : ''}" data-tcr-status="failure">✕ 失败</button>`
    ].join('');

    let listHtml = '';
    if (tcrState.loading && !tcrState.loadedOnce) {
        listHtml = '<div class="hint">正在读取 VCP 工具调用流水...</div>';
    } else if (tcrState.error) {
        listHtml = `<div class="hint" style="color:var(--err);">${escapeHtml(tcrState.error)}</div>`;
    } else if (!records.length) {
        listHtml = '<div class="hint">当前筛选条件下暂无工具调用记录。勾选「含OneRing」或切回「全部」可查看更多。</div>';
    } else {
        listHtml = records.map(r => {
            const cardCls = r.status === 'running' ? 'running' : (r.success ? 'ok' : 'err');
            const dotCls = r.status === 'running' ? '' : (r.success ? 'ok' : 'err');
            const durText = Number.isFinite(r.durationMs) ? `${r.durationMs}ms` : '-';
            const durCls = Number.isFinite(r.durationMs)
                ? (r.durationMs < 500 ? 'fast' : (r.durationMs < 2000 ? 'mid' : 'slow'))
                : '';
            const rawShortId = r.id ? (r.id.length > 18 ? `${r.id.slice(0, 10)}…${r.id.slice(-6)}` : r.id) : '';
            const shortId = maskForDemo(rawShortId);
            const isExpanded = tcrExpandedIds.has(r.id);
            const isLoadingDetail = tcrLoadingDetailIds.has(r.id);
            const detail = tcrDetails.get(r.id);

            let detailHtml = '';
            if (isExpanded) {
                if (isLoadingDetail) {
                    detailHtml = '<div class="tcr-detail"><div class="hint">正在加载完整入参/返回值...</div></div>';
                } else if (detail?.error) {
                    detailHtml = `<div class="tcr-detail"><div class="hint" style="color:var(--err);">${escapeHtml(detail.error)}</div></div>`;
                } else if (detail) {
                    detailHtml = `
                      <div class="tcr-detail">
                        <div class="tcr-detail-label">完整入参 (callContent)</div>
                        <pre class="tcr-pre">${highlightJsonHtml(detail.callDetail || '(空)')}</pre>
                        <div class="tcr-detail-label">${detail.errorText ? '错误信息' : '完整返回 (returnContent)'}</div>
                        <pre class="tcr-pre">${highlightJsonHtml(detail.errorText || detail.returnDetail || '(空)')}</pre>
                      </div>
                    `;
                }
            }

            return `
              <div class="tcr-card ${cardCls}" data-tcr-id="${escapeHtml(r.id)}">
                <div class="tcr-head">
                  <div class="tcr-title">
                    <span class="dot ${dotCls}" title="${escapeHtml(r.status)}"></span>
                    <span class="tcr-tool">${escapeHtml(r.toolName)}</span>
                    ${r.command ? `<span class="tcr-cmd">${escapeHtml(r.command)}</span>` : ''}
                  </div>
                  <div class="tcr-right">
                    <span class="tcr-dur ${durCls}">${escapeHtml(durText)}</span>
                    <span>${escapeHtml(r.timeLabel)}</span>
                  </div>
                </div>
                <div class="tcr-meta">
                  <span class="tcr-tag${r.sourceNode === 'human/tool' ? ' src-agy' : ''}">${escapeHtml(r.sourceLabel)}</span>
                  ${r.caller ? `<span class="tcr-tag">${escapeHtml(r.caller)}</span>` : ''}
                  ${!r.success ? `<span class="tcr-tag status-err">${escapeHtml(r.status)}</span>` : ''}
                  ${r.status === 'running' ? '<span class="tcr-tag status-run">running</span>' : ''}
                  ${shortId ? `<span class="tcr-id" title="${escapeHtml(maskForDemo(r.id))}">${escapeHtml(shortId)}</span>` : ''}
                </div>
                ${r.argsPreview ? `<div class="tcr-preview"><strong>入参</strong>${escapeHtml(maskForDemo(r.argsPreview))}</div>` : ''}
                ${r.errorText
                    ? `<div class="tcr-preview err"><strong>错误</strong>${escapeHtml(maskForDemo(r.errorText))}</div>`
                    : (r.returnPreview ? `<div class="tcr-preview"><strong>返回</strong>${escapeHtml(maskForDemo(r.returnPreview))}</div>` : '')}
                <div class="tcr-ops">
                  <button class="btn xs" data-tcr-act="detail">${isExpanded ? '收起详情' : '查看详情'}</button>
                  ${r.id ? '<button class="btn xs ghost" data-tcr-act="copy-id">复制ID</button>' : ''}
                </div>
                ${detailHtml}
              </div>
            `;
        }).join('');
    }

    sec.innerHTML = `
      <div class="section-title">
        <span class="row" style="gap:6px;">
          <span>🔧 工具调用实况</span>
          ${countLabel ? `<span class="section-title-sub">${escapeHtml(countLabel)}</span>` : ''}
          ${tcrAutoRefresh ? '<span class="live-badge"><span class="dot pulse" style="width:5px;height:5px;"></span>监听中</span>' : ''}
        </span>
        <div class="row" style="gap:5px;">
          <label style="display:inline-flex;align-items:center;gap:3px;font-size:10.5px;font-weight:500;cursor:pointer;color:var(--fg-2);" title="开启后每 5 秒静默刷新">
            <input type="checkbox" id="tcrAutoCb" ${tcrAutoRefresh ? 'checked' : ''} style="margin:0;accent-color:var(--ok);" /> 自动
          </label>
          <button class="btn xs ghost" id="tcrRefreshBtn" ${tcrState.loading ? 'disabled' : ''} title="刷新工具调用记录">
            <span class="${tcrState.loading ? 'spinning' : ''}">↻</span>
          </button>
        </div>
      </div>
      <div class="filter-pills">
        ${scopePills}
        ${statusPills}
        <label style="display:inline-flex;align-items:center;gap:3px;font-size:10.5px;color:var(--fg-2);cursor:pointer;margin-left:2px;">
          <input type="checkbox" id="tcrOneRingCb" ${tcrIncludeOneRing ? 'checked' : ''} style="margin:0;accent-color:var(--active-accent);" /> 含OneRing
        </label>
      </div>
      <div class="row">
        <input class="input" id="tcrSearchInput" placeholder="搜索工具名 / 命令 / 参数 / 返回 / tcr-ID..." value="${escapeHtml(tcrSearch)}" />
        <button class="btn sm" id="tcrSearchBtn" style="flex-shrink:0;">查询</button>
      </div>
      <div class="tcr-list" id="tcrList">${listHtml}</div>
    `;

    updateTabBadges();

    $('tcrRefreshBtn').onclick = () => void loadToolCalls();
    $('tcrAutoCb').onchange = e => {
        setTcrAutoRefresh(e.target.checked);
        renderToolCalls();
        showToast(tcrAutoRefresh ? '已开启工具实况 5 秒实时监听' : '已关闭自动监听', 'ok');
    };
    $('tcrOneRingCb').onchange = e => {
        tcrIncludeOneRing = e.target.checked;
        void loadToolCalls();
    };
    $('tcrSearchInput').oninput = e => {
        tcrSearch = e.target.value;
    };
    $('tcrSearchInput').onkeydown = e => {
        if (e.key === 'Enter') {
            e.preventDefault();
            void loadToolCalls();
        }
    };
    $('tcrSearchBtn').onclick = () => void loadToolCalls();

    sec.querySelectorAll('[data-tcr-scope]').forEach(btn => {
        btn.onclick = () => {
            tcrScope = btn.dataset.tcrScope;
            void loadToolCalls();
        };
    });
    sec.querySelectorAll('[data-tcr-status]').forEach(btn => {
        btn.onclick = () => {
            tcrStatus = btn.dataset.tcrStatus;
            void loadToolCalls();
        };
    });

    $('tcrList').onclick = async e => {
        const btn = e.target.closest('button[data-tcr-act]');
        if (!btn) return;
        const card = btn.closest('.tcr-card');
        const id = card?.dataset?.tcrId;
        if (!id) return;
        if (btn.dataset.tcrAct === 'detail') {
            await toggleToolCallDetail(id);
        } else if (btn.dataset.tcrAct === 'copy-id') {
            const ok = await copyText(id);
            showToast(ok ? `已复制 ID：${maskForDemo(id)}` : id, ok ? 'ok' : '');
        }
    };
}

/* ---------- Agent Config Editor (with local diary-grid re-render fix + Accent Swatches!) ---------- */
function renderDiaryGridOnly(selectedSet) {
    const grid = $('diaryGrid');
    const countEl = $('selCount');
    if (!grid) return;
    const filteredDiaries = (state.availableDiaries || []).filter(d =>
        !diaryFilter || d.toLowerCase().includes(diaryFilter.toLowerCase())
    );
    grid.innerHTML = filteredDiaries.length
        ? filteredDiaries.map(d => `
            <label class="diary-item">
              <input type="checkbox" value="${escapeHtml(d)}" ${selectedSet.has(d) ? 'checked' : ''} />
              <span>${escapeHtml(d)}</span>
            </label>
          `).join('')
        : '<div class="hint" style="grid-column:1/-1;">无匹配日记本</div>';
    if (countEl) countEl.textContent = String(selectedSet.size);
}

function renderEditor() {
    const sec = $('editorSection');
    if (!sec) return;
    const agents = state.agents || [];
    if (!agents.length) {
        sec.style.display = 'none';
        sec.innerHTML = '';
        return;
    }
    if (!editingAgentName || !agents.some(x => x.name === editingAgentName)) {
        editingAgentName = state.activeAgent || agents[0].name;
    }
    const a = agents.find(x => x.name === editingAgentName);
    if (!a) {
        sec.style.display = 'none';
        return;
    }
    sec.style.display = 'flex';
    const selectedSet = new Set(a.diaries || []);
    let chosenColor = a.accentColor || '#3b82f6';

    const agentPills = agents.map(x =>
        `<button class="pill${x.name === a.name ? ' active' : ''}" data-pick-edit="${escapeHtml(x.name)}">` +
        `<span class="cat-dot" style="background:${escapeHtml(x.accentColor || '#3b82f6')};"></span>${escapeHtml(x.name)}</button>`
    ).join('');

    const swatchHtml = ACCENT_SWATCHES.map(hex =>
        `<button type="button" class="swatch${chosenColor.toLowerCase() === hex.toLowerCase() ? ' selected' : ''}" data-swatch="${hex}" style="background:${hex};" title="${hex}"></button>`
    ).join('');

    sec.innerHTML = `
      <div class="section-title">
        <span>⚙️ 角色配置</span>
      </div>
      <div class="filter-pills" id="editorAgentPills">${agentPills}</div>
      <div class="row">
        <label class="field" style="flex:1;">定位简介
          <input class="input" id="edTitle" value="${escapeHtml(a.title || '')}" />
        </label>
        <label class="field" style="width:88px;">V工程署名
          <input class="input" id="edMaid" value="${escapeHtml(a.maid || a.name)}" />
        </label>
      </div>
      <label class="field">角色主题色（点击即实时预览，点底部「保存配置」生效）<span id="edColorPreviewTag" style="margin-left:6px;font-family:var(--mono);color:var(--active-accent);"></span>
        <div class="swatch-row" id="edSwatches">
          ${swatchHtml}
          <input type="color" id="edColorCustom" value="${escapeHtml(chosenColor)}" title="自定义颜色" style="width:24px;height:22px;padding:0;border:1px solid var(--border);border-radius:5px;background:transparent;cursor:pointer;" />
        </div>
      </label>
      <div class="toggle-grid">
        <label class="toggle-chip">
          <input type="checkbox" id="edPassiveRecall" ${a.passiveRecallEnabled !== false ? 'checked' : ''} /> 被动记忆召回
        </label>
        <label class="toggle-chip" style="justify-content:space-between;">
          <span>召回条数 k</span>
          <input class="input" id="edPassiveK" type="number" min="1" max="20" value="${Number.isSafeInteger(a.passiveRecallK) ? a.passiveRecallK : (a.defaultK || 5)}" style="width:46px;padding:1px 4px;text-align:center;" />
        </label>
        <label class="toggle-chip">
          <input type="checkbox" id="edAssoc" ${a.defaultAssociate ? 'checked' : ''} /> 联想共现
        </label>
        <label class="toggle-chip">
          <input type="checkbox" id="edOneRing" ${a.oneRingEnabled !== false ? 'checked' : ''} /> 启用 OneRing
        </label>
        <label class="toggle-chip">
          <input type="checkbox" id="edAutoOneRing" ${a.autoOneRingSync !== false ? 'checked' : ''} /> 自动同步 OneRing
        </label>
        <label class="toggle-chip">
          <input type="checkbox" id="edAutoDiary" ${a.autoDiaryEnabled !== false ? 'checked' : ''} /> 允许主动写日记
        </label>
        <label class="toggle-chip" title="每轮或每隔 N 轮直接复用 agents/<agent>.md 原文重注，防止长对话或上下文压缩后人格漂移">
          <input type="checkbox" id="edPersonaRefresh" ${a.personaRefreshEnabled !== false ? 'checked' : ''} /> 防人格漂移重注
        </label>
        <label class="toggle-chip" style="justify-content:space-between;" title="1 = 每轮必注（对齐 VCPChat）；N = 每 N 轮重注；0 = 仅上下文压缩后补注">
          <span>重注间隔(轮)</span>
          <input class="input" id="edPersonaInterval" type="number" min="0" max="50" value="${Number.isSafeInteger(a.personaRefreshInterval) ? a.personaRefreshInterval : 1}" style="width:46px;padding:1px 4px;text-align:center;" />
        </label>
        <label class="toggle-chip" title="直接通过 AntigravityBridge.recall 走 VChat 原生 RAGDiaryPlugin 管线（完整对齐 Agent.txt 的 ::Time/::Group/::RiverMemo/::Rerank+/::Truncate 与 EPA 动态 K，无需手动调 K）；失败或未安装时自动回退下方 /v1/memory/search">
          <input type="checkbox" id="edNativeRagBridge" ${a.nativeRagBridgeEnabled !== false ? 'checked' : ''} /> 原生 VCP 记忆桥接
        </label>
        <label class="toggle-chip" title="原生桥接时一并注入 Agent.txt 中的 [[VCP元思考V3:...]] 符号罗盘（<40 token）">
          <input type="checkbox" id="edNativeMetaV3" ${a.nativeRagIncludeMetaV3 !== false ? 'checked' : ''} /> 桥接·元思考 V3
        </label>
        <label class="toggle-chip" title="原生桥接时一并执行 Agent.txt 中的 TDB 冷知识库检索（无命中为 0 字符）">
          <input type="checkbox" id="edNativeTdb" ${a.nativeRagIncludeTdb !== false ? 'checked' : ''} /> 桥接·冷知识库
        </label>
        <label class="toggle-chip" title="原生桥接时是否同时注入旧版 V2 元思考链（篇幅较长，默认关闭）">
          <input type="checkbox" id="edNativeMetaV2" ${a.nativeRagIncludeMetaV2 ? 'checked' : ''} /> 桥接·旧版 V2 链
        </label>
        <label class="toggle-chip" title="原生桥接时是否一并注入 [[VCPTimeLine::...]] 月度时间线（默认关闭）">
          <input type="checkbox" id="edNativeTimeline" ${a.nativeRagIncludeTimeline ? 'checked' : ''} /> 桥接·月度时间线
        </label>
        <label class="toggle-chip" title="标准模式（关闭原生桥接或回退时）透传给 /v1/memory/search 的元思考 V3 星池">
          <input type="checkbox" id="edMetaThinking" ${a.metaThinkingEnabled ? 'checked' : ''} /> 元思考 V3 星池
        </label>
        <label class="toggle-chip" title="标准模式启用元思考星池 Group 聚合模式">
          <input type="checkbox" id="edMetaGroup" ${a.metaThinkingGroup ? 'checked' : ''} /> 星池 Group 模式
        </label>
      </div>
      <div class="hint">💡 开启「原生 VCP 记忆桥接」后，被动召回直接按 VCP 端 <code>Agent/${escapeHtml(a.name)}.txt</code> 跑完 <code>::Time/::Group/::RiverMemo/::Rerank+/::Truncate</code> 与 EPA 动态 K；下方 k 值与日记本勾选作为主动检索及降级回退使用。</div>
      <div class="row">
        <label class="field" style="flex:1.4;">核心幽灵锚 coreTags（逗号分隔，最多16个）
          <input class="input" id="edCoreTags" placeholder="例如：核心偏好,架构红线" value="${escapeHtml((Array.isArray(a.coreTags) ? a.coreTags : []).join(', '))}" />
        </label>
        <label class="field" style="flex:0.8;">元思考星池名（留空用默认）
          <input class="input" id="edMetaPool" placeholder="可选" value="${escapeHtml(a.metaThinkingPool || '')}" />
        </label>
      </div>
      <label class="field">绑定日记本（已选 <span id="selCount">${selectedSet.size}</span> 本）
        <input class="input" id="diarySearch" placeholder="搜索过滤日记本..." value="${escapeHtml(diaryFilter)}" />
      </label>
      <div class="diary-grid" id="diaryGrid"></div>
      <label class="field">人设文件（agents/${escapeHtml(a.personaFile || a.name + '.md')}）
        <textarea id="edPersona">${escapeHtml(a.personaText || '')}</textarea>
      </label>
      <div class="row" style="justify-content:space-between;padding-top:2px;">
        <button class="btn danger sm" id="delAgentBtn">${confirmDeleteAgentName === a.name ? '再次点击确认移除' : '移除角色'}</button>
        <button class="btn primary" id="saveAgentBtn">保存配置</button>
      </div>
    `;

    renderDiaryGridOnly(selectedSet);

    $('editorAgentPills').onclick = e => {
        const btn = e.target.closest('button[data-pick-edit]');
        if (!btn) return;
        editingAgentName = btn.dataset.pickEdit;
        confirmDeleteAgentName = null;
        diaryFilter = '';
        syncActiveAccent();
        renderAgents();
        renderEditor();
    };

    const updateSwatchSelection = hex => {
        chosenColor = hex;
        $('edColorCustom').value = hex;
        $('edSwatches').querySelectorAll('.swatch').forEach(s => {
            s.classList.toggle('selected', s.dataset.swatch.toLowerCase() === hex.toLowerCase());
        });
        // Instant live preview across the panel & editing agent's card!
        document.documentElement.style.setProperty('--active-accent', hex);
        const tag = $('edColorPreviewTag');
        if (tag) tag.textContent = hex !== (a.accentColor || '#3b82f6') ? `预览中 ${hex}（待保存）` : hex;
        document.querySelectorAll('#agentList .agent-card').forEach((card, idx) => {
            if (agents[idx]?.name === a.name) {
                card.style.setProperty('--card-accent', hex);
            }
        });
    };
    $('edSwatches').onclick = e => {
        const sw = e.target.closest('button[data-swatch]');
        if (sw) updateSwatchSelection(sw.dataset.swatch);
    };
    $('edColorCustom').oninput = e => updateSwatchSelection(e.target.value);

    // Local diary-grid-only re-render: NEVER wipes unsaved edits in title/maid/personaText!
    $('diarySearch').oninput = e => {
        diaryFilter = e.target.value;
        renderDiaryGridOnly(selectedSet);
    };
    $('diaryGrid').onchange = e => {
        const cb = e.target;
        if (cb.checked) selectedSet.add(cb.value);
        else selectedSet.delete(cb.value);
        a.diaries = Array.from(selectedSet);
        $('selCount').textContent = String(selectedSet.size);
    };

    $('saveAgentBtn').onclick = async () => {
        showToast(`正在保存 ${a.name}...`, '', 0);
        const parsedK = Number.parseInt($('edPassiveK').value, 10);
        const passiveRecallK = Number.isSafeInteger(parsedK) ? Math.max(1, Math.min(20, parsedK)) : 5;
        const parsedInterval = Number.parseInt($('edPersonaInterval')?.value, 10);
        const personaRefreshInterval = Number.isSafeInteger(parsedInterval) ? Math.max(0, Math.min(50, parsedInterval)) : 1;
        const coreTags = String($('edCoreTags')?.value || '')
            .split(/[,，|]/)
            .map(s => s.trim())
            .filter(Boolean)
            .slice(0, 16);
        const res = await app.callServerTool({
            name: 'vcp_studio_save_agent',
            arguments: {
                name: a.name,
                title: $('edTitle').value,
                maid: $('edMaid').value,
                accentColor: chosenColor,
                oneRingEnabled: $('edOneRing').checked,
                autoOneRingSync: $('edAutoOneRing').checked,
                passiveRecallEnabled: $('edPassiveRecall').checked,
                passiveRecallK,
                autoDiaryEnabled: $('edAutoDiary').checked,
                defaultAssociate: $('edAssoc').checked,
                coreTags,
                metaThinkingEnabled: Boolean($('edMetaThinking')?.checked),
                metaThinkingPool: String($('edMetaPool')?.value || '').trim(),
                metaThinkingGroup: Boolean($('edMetaGroup')?.checked),
                personaRefreshEnabled: Boolean($('edPersonaRefresh')?.checked),
                personaRefreshInterval,
                nativeRagBridgeEnabled: Boolean($('edNativeRagBridge')?.checked),
                nativeRagIncludeMetaV3: Boolean($('edNativeMetaV3')?.checked),
                nativeRagIncludeTdb: Boolean($('edNativeTdb')?.checked),
                nativeRagIncludeMetaV2: Boolean($('edNativeMetaV2')?.checked),
                nativeRagIncludeTimeline: Boolean($('edNativeTimeline')?.checked),
                diaries: Array.from(selectedSet),
                personaText: $('edPersona').value
            }
        });
        if (res?.structuredContent) {
            state = { ...state, ...res.structuredContent, health: state.health };
            confirmDeleteAgentName = null;
            renderAll();
            showToast(`已保存「${a.name}」配置与主题色`, 'ok');
        } else {
            showToast('保存失败', 'err');
        }
    };

    $('delAgentBtn').onclick = async () => {
        if (confirmDeleteAgentName !== a.name) {
            confirmDeleteAgentName = a.name;
            $('delAgentBtn').textContent = '再次点击确认移除';
            return;
        }
        confirmDeleteAgentName = null;
        const res = await app.callServerTool({
            name: 'vcp_studio_delete_agent',
            arguments: { agentName: a.name }
        });
        if (res?.structuredContent) {
            editingAgentName = null;
            state = { ...state, ...res.structuredContent, health: state.health };
            renderAll();
            showToast(`已从面板移除「${a.name}」（不影响 VCP 原文件）`, 'ok');
        }
    };
}

function renderAll() {
    renderHealth();
    renderAgents();
    renderAgentSoul();
    renderOneRing();
    renderTopics();
    renderToolCalls();
    renderImportSelect();
    renderEditor();
    updateTabBadges();
}

async function refreshState() {
    const rbtn = $('refreshBtn');
    if (rbtn) rbtn.innerHTML = '<span class="spinning">↻</span>';
    showToast('正在刷新 VCP 状态...', '', 0);
    try {
        const res = await app.callServerTool({
            name: 'vcp_studio_get_state',
            arguments: { skipHealth: false }
        });
        if (res?.structuredContent) {
            state = res.structuredContent;
            renderAll();
            void loadAgentSoulPreview(true);
            void loadOneRingPreview(true);
            void loadToolCalls(true);
            showToast('状态已刷新', 'ok', 1800);
        }
    } catch (err) {
        showToast(`刷新失败: ${err?.message || err}`, 'err');
    } finally {
        if (rbtn) rbtn.textContent = '↻';
    }
}

let appConnected = false;

app.ontoolresult = result => {
    caps = app.getHostCapabilities() || caps;
    if (result?.structuredContent && Array.isArray(result.structuredContent.agents)) {
        state = result.structuredContent;
        renderAll();
        if (appConnected) {
            if (state.activeAgent && soulState.loadedFor !== state.activeAgent) {
                void loadAgentSoulPreview(true);
            }
            if (state.activeAgent && oneRingState.loadedFor !== state.activeAgent) {
                void loadOneRingPreview(true);
            }
            if (!tcrState.loadedOnce) {
                void loadToolCalls(true);
            }
        }
    }
};
app.onhostcontextchanged = ctx => {
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

$('toast').onclick = () => showToast('');
$('tabBar').onclick = e => {
    const btn = e.target.closest('button[data-tab]');
    if (btn) switchTab(btn.dataset.tab);
};
$('demoModeBtn').onclick = () => {
    demoMaskMode = !demoMaskMode;
    const btn = $('demoModeBtn');
    btn.classList.toggle('demo-on', demoMaskMode);
    btn.textContent = demoMaskMode ? '👁 脱敏中' : '👁 脱敏';
    renderAgentSoul();
    renderOneRing();
    renderTopicListOnly();
    renderToolCalls();
    showToast(demoMaskMode ? '已开启演示脱敏模式（本地路径与长 ID 已遮罩）' : '已关闭演示脱敏模式', 'ok');
};
$('refreshBtn').onclick = () => void refreshState();
$('neutralBtn').onclick = async () => {
    showToast('正在切回默认反重力模式...', '', 0);
    try {
        await app.callServerTool({
            name: 'vcp_studio_activate_agent',
            arguments: { agentName: '' }
        });
        state.activeAgent = '';
        state.topics = [];
        if (caps.updateModelContext) {
            await app.updateModelContext({ content: [] });
        }
        renderAll();
        showToast('已切回默认反重力模式', 'ok');
    } catch (err) {
        showToast(`切换失败: ${err?.message || err}`, 'err');
    }
};
$('importBtn').onclick = async () => {
    const vcpAgentName = $('importSelect').value;
    if (!vcpAgentName) return;
    showToast(`正在导入 ${vcpAgentName}...`, '', 0);
    try {
        const res = await app.callServerTool({
            name: 'vcp_studio_import_vcp_agent',
            arguments: { vcpAgentName }
        });
        if (res?.structuredContent) {
            state = { ...state, ...res.structuredContent, health: state.health };
            editingAgentName = vcpAgentName;
            renderAll();
            showToast(`已导入「${vcpAgentName}」，点击头像即可切换`, 'ok');
        } else {
            showToast(res?.content?.[0]?.text || '导入失败', 'err');
        }
    } catch (err) {
        showToast(`导入失败: ${err?.message || err}`, 'err');
    }
};

(async () => {
    await app.connect();
    appConnected = true;
    const hostCtx = app.getHostContext();
    if (hostCtx?.theme) applyDocumentTheme(hostCtx.theme);
    if (hostCtx?.styles?.variables) applyHostStyleVariables(hostCtx.styles.variables);
    caps = app.getHostCapabilities() || {};

    document.addEventListener('visibilitychange', () => {
        if (document.hidden) stopSoulAstroLoop();
        else syncSoulAstroLoop();
    });
    if (!state.agents.length) {
        await refreshState();
    } else {
        renderAll();
        void loadAgentSoulPreview(true);
        void loadOneRingPreview(true);
        void loadToolCalls(true);
    }
})().catch(err => {
    showToast(`初始化失败: ${err?.message || err}`, 'err');
});
