import { extractFeishuDocumentLinks, normalizeSourceDisplayText } from './source-display.mjs';
import { hasReusableSavedDraft, isAuthorizedReplySource, shouldOfferReplyDraft } from './reply-action.mjs';

const TOKEN_STORAGE_KEY = 'briefdesk_session_token';
const DEVICE_STORAGE_KEY = 'briefdesk_device_name';

function safeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

const CHANNEL_LABELS = {
  email: '邮件',
  feishu: '飞书',
  wecom: '企微',
  msgraph: 'M365',
  public: '公开信源',
};

const WORK_ITEM_STATUS = {
  published: { label: '待处理', tone: 'tone-priority' },
  pending_verification: { label: '待核实', tone: 'tone-gold' },
  stale: { label: '需重算', tone: 'tone-error' },
  completed: { label: '已完成', tone: 'tone-green' },
  muted: { label: '已静音', tone: 'tone-neutral' },
};

const COVERAGE_META = {
  complete: { label: '覆盖完整', tone: 'tone-green' },
  partial: { label: '部分覆盖', tone: 'tone-gold' },
  gap: { label: '存在缺口', tone: 'tone-error' },
  pending: { label: '待首次同步', tone: 'tone-neutral' },
};

const DECISION_ACTIONS = [
  { action: 'proceed', label: '继续推进' },
  { action: 'verify', label: '先核实' },
  { action: 'defer', label: '稍后处理' },
  { action: 'close', label: '标记完成' },
  { action: 'mute', label: '静音' },
];

const state = {
  requireAuth: false,
  workspaceMode: 'workspace',
  sampleData: false,
  connectionCount: 0,
  token: localStorage.getItem(TOKEN_STORAGE_KEY) || '',
  deviceName: localStorage.getItem(DEVICE_STORAGE_KEY) || '私有实例',
  authenticated: false,
  pendingDeepWorkItemId: null,

  activeScreen: 'brief', // brief | relationships | governance | evidence
  evidenceReturnTo: 'brief', // brief | relationships

  brief: {
    groupBy: 'person',
    status: 'pending',
    q: '',
    loading: false,
    error: null,
    data: { items: [], groups: null, counts: { pending: 0, completed: 0, total: 0 } },
    scrollTop: 0,
    lastFocusedWorkItemId: null,
  },

  relationships: {
    people: [],
    selectedPersonId: null,
    recordPersonId: null,
    selectedDetail: null,
    mobileDetailOpen: false,
    loading: false,
  },

  evidence: {
    workItemId: null,
    item: null,
    activeCitationIdx: 0,
    activePane: 'summary', // summary | sources
    decisionNotes: new Map(),
    loading: false,
    draftOpen: false,
    draftDirtyByItem: new Map(),
    draftEditCounterByItem: new Map(),
    draftTriggerEl: null,
  },

  governance: {
    tab: 'connections', // connections | identity | notifications
    returnTo: 'brief',
    connections: [],
    suggestions: [],
    notifications: [],
    briefRuns: [],
    briefRunsUnavailable: false,
    triggerEl: null,
  },

  lastSyncAt: null,
  syncStatus: 'ready', // ready | syncing
  isComposingSearch: false,
};

// ── DOM & Formatting Helpers ──────────────────────────────────────────────────
function $(id) {
  return document.getElementById(id);
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'dataset' && typeof v === 'object') {
      for (const [dk, dv] of Object.entries(v)) {
        if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
      }
    } else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (v === true) {
      node.setAttribute(k, '');
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function svgIcon(symbolId, width = 14, height = 14) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${symbolId}`);
  svg.appendChild(use);
  return svg;
}

function createJianIllustration() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '14 7 44 49');
  svg.setAttribute('width', '64');
  svg.setAttribute('height', '64');
  svg.setAttribute('aria-hidden', 'true');

  const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  g.setAttribute('fill', 'none');
  g.setAttribute('stroke', '#20201E');
  g.setAttribute('stroke-linecap', 'round');
  g.setAttribute('stroke-linejoin', 'round');

  const body = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  body.setAttribute('stroke-width', '.86');
  body.setAttribute(
    'd',
    'M47.7 13C46.7 13.7 46.3 15.1 46.2 16.9C46.3 27 46.3 39.4 46 45.1C45.7 49.7 42.2 53.1 35.9 53.2C29.6 53.3 25.2 49.8 24.3 44.5C23.4 39 23.8 24.2 24.1 17.8C24.4 12.7 27.9 9.6 32.5 9.4C37.2 9.2 40.4 12.2 40.6 17.5C40.8 27.1 40.7 37.7 40.5 44.1C40.3 48 38.2 50.2 35.1 50.2C32.1 50.3 29.6 48.1 29.4 45.2C28.9 36.3 28.9 24.8 29 20.4C29 18.9 28.7 18.1 28 17.8',
  );
  const smile = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  smile.setAttribute('stroke-width', '.56');
  smile.setAttribute('d', 'M33.7 29.8C34.7 30.4 36.3 30.4 37.2 29.7');
  g.append(body, smile);

  const eyeL = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  eyeL.setAttribute('fill', '#D65332');
  eyeL.setAttribute('d', 'M32.2 21C33 20.8 33.8 20.9 34.5 21.2C34.5 22.6 34.4 24.1 34.3 25.5C33.6 25.7 32.9 25.7 32.2 25.5C32.2 24 32.2 22.5 32.2 21Z');
  const eyeR = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  eyeR.setAttribute('fill', '#D65332');
  eyeR.setAttribute('d', 'M36.7 21C37.4 20.8 38.1 20.9 38.7 21.1C38.6 22.6 38.6 24.1 38.5 25.5C37.8 25.7 37.1 25.7 36.6 25.5C36.7 24 36.7 22.5 36.7 21Z');

  svg.append(g, eyeL, eyeR);
  return svg;
}

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function formatLocalTime(iso) {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function initialsOf(name) {
  const raw = String(name || 'BD').trim();
  if (!raw) return 'BD';
  const parts = raw.split(/\s+/);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return raw.slice(0, 2).toUpperCase();
}

function displayWorkItemTitle(title) {
  return String(title || '')
    .replace(/^(?:待处理|待跟进|待核实|需重算|已完成)\s*[·:：]\s*/u, '');
}

let toastTimer = null;
function showToast(message, { error = false, duration = 3000 } = {}) {
  const banner = $('toast-banner');
  const msgNode = $('toast-message');
  if (!banner || !msgNode) return;
  clearTimeout(toastTimer);
  msgNode.textContent = message;
  banner.classList.toggle('is-error', Boolean(error));
  banner.hidden = false;
  toastTimer = setTimeout(() => {
    banner.hidden = true;
  }, duration);
}

// ── API Client & Auth State ───────────────────────────────────────────────────
async function apiFetch(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (state.token) {
    headers.set('Authorization', `Bearer ${state.token}`);
  }
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json; charset=utf-8');
  }

  const response = await fetch(path, {
    ...options,
    headers,
  });

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (response.status === 401 && path !== '/api/v1/pairing/exchange') {
    state.authenticated = false;
    showAuthGate('设备会话无效或已撤销，请重新配对或输入有效会话 Token。');
    const err = new Error(payload?.error || 'session_revoked_or_invalid');
    err.status = 401;
    throw err;
  }

  if (!response.ok) {
    const err = new Error(payload?.error || `HTTP ${response.status}`);
    err.status = response.status;
    err.payload = payload;
    throw err;
  }
  return payload;
}

function showAuthGate(errorText = '') {
  if (!$('mail-connection-form-panel').hidden) setMailForm(false);
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  $('auth-gate').hidden = false;
  $('screen-brief').hidden = true;
  $('screen-relationships').hidden = true;
  $('screen-contact-record').hidden = true;
  $('screen-governance').hidden = true;
  $('screen-evidence').hidden = true;
  $('evidence-back-btn').hidden = true;
  $('topbar-title').textContent = '实例鉴权';
  $('menu-auth-state').textContent = '待配对';

  const hint = $('auth-deeplink-hint');
  if (state.pendingDeepWorkItemId) {
    hint.textContent = `完成设备会话验证后，将打开受保护事项：${state.pendingDeepWorkItemId}`;
    hint.hidden = false;
  } else {
    hint.hidden = true;
  }

  const errEl = $('auth-error-msg');
  if (errorText) {
    errEl.textContent = errorText;
    errEl.hidden = false;
  } else {
    errEl.hidden = true;
  }
}

function hideAuthGate() {
  $('auth-gate').hidden = true;
  $('auth-error-msg').hidden = true;
  $('menu-auth-state').textContent = state.sampleData
    ? '样例'
    : state.requireAuth ? '已配对' : '本地模式';
}

function setSessionToken(token, deviceName = 'BriefDesk Web Console') {
  state.token = String(token || '').trim();
  state.deviceName = deviceName || 'BriefDesk Web Console';
  if (state.token) {
    localStorage.setItem(TOKEN_STORAGE_KEY, state.token);
    localStorage.setItem(DEVICE_STORAGE_KEY, state.deviceName);
  } else {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
  }
  $('menu-auth-action').title = state.deviceName;
}

// ── Navigation & Sync Chrome ──────────────────────────────────────────────────
function updateNavigationChrome() {
  const screen = state.activeScreen;
  const highlightTarget = screen === 'evidence' ? state.evidenceReturnTo
    : screen === 'contact-record' ? 'relationships' : screen;

  const navBrief = $('nav-brief');
  const navRel = $('nav-relationships');
  const mobBrief = $('mobile-nav-brief');
  const mobRel = $('mobile-nav-relationships');

  navBrief.classList.toggle('active', highlightTarget === 'brief');
  navRel.classList.toggle('active', highlightTarget === 'relationships');
  mobBrief.classList.toggle('active', highlightTarget === 'brief');
  mobRel.classList.toggle('active', highlightTarget === 'relationships');

  if (highlightTarget === 'brief') {
    navBrief.setAttribute('aria-current', 'page');
    mobBrief.setAttribute('aria-current', 'page');
    navRel.removeAttribute('aria-current');
    mobRel.removeAttribute('aria-current');
  } else if (highlightTarget === 'relationships') {
    navRel.setAttribute('aria-current', 'page');
    mobRel.setAttribute('aria-current', 'page');
    navBrief.removeAttribute('aria-current');
    mobBrief.removeAttribute('aria-current');
  } else {
    navBrief.removeAttribute('aria-current');
    navRel.removeAttribute('aria-current');
    mobBrief.removeAttribute('aria-current');
    mobRel.removeAttribute('aria-current');
  }

  $('screen-brief').hidden = screen !== 'brief';
  $('screen-relationships').hidden = screen !== 'relationships';
  $('screen-contact-record').hidden = screen !== 'contact-record';
  $('screen-governance').hidden = screen !== 'governance';
  $('screen-evidence').hidden = screen !== 'evidence';
  const isFirstRun = !state.sampleData && state.connectionCount === 0;
  $('brief-search-form').hidden = screen !== 'brief' || isFirstRun;
  $('account-trigger').classList.toggle('is-active', screen === 'governance');

  const backBtn = $('evidence-back-btn');
  const topbarIcon = $('topbar-icon');
  const topbarTitle = $('topbar-title');

  if (screen === 'brief') {
    backBtn.hidden = true;
    topbarIcon.className = 'topbar-icon assistant-icon';
    clearNode(topbarIcon);
    topbarIcon.appendChild(svgIcon('i-brief-assistant', 18, 18));
    topbarTitle.textContent = '我的简报';
  } else if (screen === 'relationships') {
    backBtn.hidden = true;
    topbarIcon.className = 'topbar-icon contact-icon';
    clearNode(topbarIcon);
    topbarIcon.appendChild(svgIcon('i-contact-followup', 18, 18));
    topbarTitle.textContent = '客户跟进';
  } else if (screen === 'contact-record') {
    backBtn.hidden = false;
    $('evidence-back-label').textContent = '客户跟进';
    backBtn.setAttribute('aria-label', '返回客户跟进');
    topbarIcon.className = 'topbar-icon contact-icon';
    clearNode(topbarIcon);
    topbarIcon.appendChild(svgIcon('i-contact-followup', 18, 18));
    topbarTitle.textContent = '联系人资料';
  } else if (screen === 'governance') {
    backBtn.hidden = false;
    const returnLabel = state.governance.returnTo === 'relationships' ? '客户跟进' : '我的简报';
    $('evidence-back-label').textContent = returnLabel;
    backBtn.setAttribute(
      'aria-label',
      state.governance.returnTo === 'relationships' ? '返回客户跟进' : '返回我的简报',
    );
    topbarIcon.className = 'topbar-icon evidence-icon';
    clearNode(topbarIcon);
    topbarIcon.appendChild(svgIcon('i-shield', 18, 18));
    topbarTitle.textContent = '来源与同步';
  } else {
    backBtn.hidden = false;
    const returnLabel = state.evidenceReturnTo === 'relationships' ? '客户跟进' : '我的简报';
    $('evidence-back-label').textContent = returnLabel;
    backBtn.setAttribute(
      'aria-label',
      state.evidenceReturnTo === 'relationships' ? '返回客户跟进' : '返回我的简报',
    );
    topbarIcon.className = 'topbar-icon evidence-icon';
    clearNode(topbarIcon);
    topbarIcon.appendChild(svgIcon('i-evidence', 18, 18));
    topbarTitle.textContent = '判断依据';
  }
}

function updateSyncDisplay() {
  const syncButton = $('source-sync-all-btn');
  if (syncButton) {
    const syncing = state.syncStatus === 'syncing';
    syncButton.disabled = syncing;
    syncButton.querySelector('span').textContent = syncing ? '同步中…' : '同步全部';
  }

  const conns = state.governance.connections;
  const coverage = (connection) => connection.mail?.coverageStatus || connection.coverageStatus;
  const completeCount = conns.filter((c) => coverage(c) === 'complete').length;
  const gapCount = conns.filter((c) => ['gap', 'partial'].includes(coverage(c)) || ['revoked', 'error'].includes(c.status)).length;
  $('statusbar-coverage').textContent =
    conns.length === 0
      ? '来源覆盖: 暂未接入来源'
      : `来源 ${completeCount}/${conns.length} 正常${gapCount > 0 ? ` · ${gapCount} 项待检查` : ''}`;

  const sugCount = (state.governance.suggestions || []).length;
  const alertCount = sugCount + gapCount;
  const accountBadge = $('account-alert-count');
  accountBadge.textContent = String(alertCount);
  accountBadge.hidden = alertCount === 0;
  const settingsLabel = alertCount ? `工作区设置，${alertCount} 项待检查` : '工作区设置';
  $('account-trigger').setAttribute('aria-label', settingsLabel);
  $('mobile-auth-btn').setAttribute('aria-label', settingsLabel);
  $('menu-connections-badge').textContent = String(gapCount);
  $('menu-connections-badge').hidden = gapCount === 0;
  $('menu-identity-badge').textContent = String(sugCount);
  $('menu-identity-badge').hidden = sugCount === 0;

  $('gov-tab-conn-count').textContent = String(conns.length);
  $('gov-tab-id-count').textContent = String(sugCount);
  $('gov-tab-notif-count').textContent = String((state.governance.notifications || []).length);
}

function updateBrowserUrl(replace = false) {
  const url = new URL(window.location.href);
  url.searchParams.delete('person');
  if (state.activeScreen === 'evidence' && state.evidence.workItemId) {
    url.searchParams.set('workItem', state.evidence.workItemId);
    url.searchParams.delete('view');
  } else {
    url.searchParams.delete('workItem');
    if (state.activeScreen === 'relationships') {
      url.searchParams.set('view', 'relationships');
    } else if (state.activeScreen === 'contact-record' && state.relationships.recordPersonId) {
      url.searchParams.set('view', 'contact');
      url.searchParams.set('person', state.relationships.recordPersonId);
    } else if (state.activeScreen === 'governance') {
      url.searchParams.set('view', 'sources');
    } else {
      url.searchParams.delete('view');
    }
  }
  if (replace) window.history.replaceState({}, '', url);
  else window.history.pushState({}, '', url);
}

// ── Screen 1: Brief View ──────────────────────────────────────────────────────
let briefRequestSeq = 0;

async function loadBrief({ restoreFocusId = null, preloadedData = null } = {}) {
  const reqSeq = ++briefRequestSeq;
  state.brief.loading = true;
  state.brief.error = null;
  $('brief-error-banner').hidden = true;
  try {
    let res = preloadedData;
    if (!res) {
      const params = new URLSearchParams({
        groupBy: state.brief.groupBy,
        status: state.brief.status,
        q: state.brief.q,
      });
      res = await apiFetch(`/api/v1/brief?${params.toString()}`);
    }
    if (reqSeq !== briefRequestSeq) return;
    state.brief.data = res;
    renderBrief({ restoreFocusId });
  } catch (err) {
    if (reqSeq !== briefRequestSeq || err.status === 401) return;
    state.brief.error = err.message || '加载简报失败';
    $('brief-error-text').textContent = `加载简报失败：${state.brief.error}`;
    $('brief-error-banner').hidden = false;
  } finally {
    if (reqSeq === briefRequestSeq) state.brief.loading = false;
  }
}

function renderBriefCard(item) {
  const done = item.status === 'completed' || item.status === 'muted';
  const statusMeta = WORK_ITEM_STATUS[item.status] || { label: item.status, tone: 'tone-neutral' };
  const candidate = item.candidate || {};
  const groupBy = state.brief.groupBy;

  let primaryHeading = item.person_name || candidate.person || '未归属联系人';
  let subMeta = item.company_name || item.companyName || '';
  if (groupBy === 'project') {
    primaryHeading = item.project_name || candidate.project || '未分类项目';
    subMeta = item.person_name || '';
  } else if (groupBy === 'company') {
    primaryHeading = item.company_name || item.companyName || '未关联公司';
    subMeta = item.person_name || '';
  } else if (groupBy === 'event') {
    primaryHeading = item.event_title || item.title;
    subMeta = item.person_name || '';
  }

  const relations = [];
  if (groupBy !== 'person' && (item.person_name || candidate.person)) {
    relations.push({ type: 'person', label: '联系人', value: item.person_name || candidate.person, filterGroup: 'person' });
  }
  if (groupBy !== 'project' && (item.project_name || candidate.project)) {
    relations.push({ type: 'project', label: '项目', value: item.project_name || candidate.project, filterGroup: 'project' });
  }
  if (groupBy !== 'company' && (item.company_name || item.companyName)) {
    relations.push({ type: 'company', label: '公司', value: item.company_name || item.companyName, filterGroup: 'company' });
  }

  const channelText = (item.channels || []).map((c) => CHANNEL_LABELS[c] || c).join(' · ') || '已归档来源';
  const scheduleLabel = candidate.suggestedFollowupTime || candidate.customerDeadline || statusMeta.label;
  const needsVerification = ['pending_verification', 'stale'].includes(item.status) ||
    (candidate.unknowns || []).length > 0 ||
    Boolean(item.review?.verificationAction);
  const displayTitle = displayWorkItemTitle(item.title);

  const openCard = () => openWorkItemEvidence(item.id, 'brief');

  return el(
    'article',
    {
      class: `brief-item is-clickable${done ? ' done-item' : ''}`,
      dataset: { workItemId: item.id },
      role: 'button',
      tabIndex: 0,
      'aria-label': `查看「${displayTitle}」的判断依据`,
      onClick: openCard,
      onKeyDown: (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        openCard();
      },
    },
    el(
      'div',
      { class: 'brief-item-body' },
      el(
        'div',
        { class: 'item-heading' },
        el(
          'div',
          { class: 'item-identity' },
          el('span', { class: 'avatar brief-item-avatar', 'aria-hidden': 'true', text: initialsOf(primaryHeading) }),
          el(
            'div',
            { class: 'item-identity-text' },
            el('span', { class: 'contact-name', text: primaryHeading }),
            subMeta ? el('span', { class: 'item-company', text: subMeta }) : null,
          ),
        ),
        el(
          'span',
          { class: `item-schedule ${statusMeta.tone}` },
          item.status === 'published' ? svgIcon('i-priority', 11, 11) : null,
          el('span', { class: 'item-schedule-text', text: `${statusMeta.label}${scheduleLabel !== statusMeta.label ? ` · ${scheduleLabel}` : ''}` }),
        ),
      ),
      el(
        'div',
        { class: 'item-details' },
        el('h3', { class: 'item-action', text: displayTitle }),
        candidate.nextStep
          ? el('p', { class: 'item-next' },
              el('b', { text: '下一步' }),
              el('span', { text: candidate.nextStep }),
            )
          : null,
      ),
      relations.length > 0
        ? el(
          'div',
          { class: 'item-relations', 'aria-label': '关联信息' },
          relations.map((rel) =>
            el(
              'span',
              {
                dataset: { relation: rel.type },
              },
              el('small', { text: rel.label }),
              el('span', { text: rel.value }),
            ),
          ),
        )
        : null,
      el(
        'div',
        { class: 'item-bottom' },
        el(
          'div',
          { class: 'item-sources-meta' },
          el('span', { class: 'item-source-text', text: channelText }),
          item.hasDraft ? el('span', { class: 'item-inline-state', text: '已有草稿' }) : null,
        ),
        el(
          'span',
          { class: 'item-operation' },
          el('span', { text: done ? '查看依据' : needsVerification ? '先核实' : '查看详情' }),
          svgIcon('i-chevron', 12, 12),
        ),
      ),
    ),
  );
}

function syncBriefControlsUi() {
  document.querySelectorAll('.brief-group-switch button').forEach((btn) => {
    const active = btn.dataset.group === state.brief.groupBy;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  document.querySelectorAll('.brief-status-tabs button').forEach((btn) => {
    const active = btn.dataset.status === state.brief.status;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
}

function renderTodayMeetings(calendar) {
  const panel = $('brief-calendar');
  panel.hidden = !calendar || state.brief.status !== 'pending' || Boolean(state.brief.q.trim());
  const content = $('brief-calendar-content');
  clearNode(content);
  if (panel.hidden) return;

  const warnings = {
    calendar_permission_required: '缺少日历只读授权',
    calendar_credential_required: '缺少可用的 Microsoft 凭证',
    calendar_timezone_invalid: '日历时区配置无效',
    calendar_sync_failed: '日历同步未完成',
  };
  for (const source of calendar.sources) {
    const text = source.status === 'complete'
      ? source.dateKey + ' · ' + source.timezone + ' · 同步于 ' + formatLocalTime(source.syncedAt)
      : warnings[source.reason] || '等待今天的日历同步';
    content.appendChild(el('p', { class: 'gov-meta', text: source.name + ' · ' + text }));
  }
  if (calendar.meetings.length === 0 && calendar.sources.every((source) => source.status === 'complete')) {
    content.appendChild(el('p', { class: 'gov-meta', text: '已同步的日历今天没有可显示的会议。' }));
  }
  for (const meeting of calendar.meetings) {
    const fmt = new Intl.DateTimeFormat('zh-CN', {
      timeZone: meeting.timezone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    const when = meeting.allDay
      ? '全天'
      : fmt.formatRange(new Date(meeting.startsAt), new Date(meeting.endsAt));
    content.appendChild(el('article', { class: 'brief-meeting' },
      el('div', { class: 'brief-meeting-head' },
        el('h3', { text: meeting.subject }),
        el('span', { class: 'gov-meta', text: when + ' · ' + meeting.timezone }),
        meeting.webUrl ? el('a', {
          href: meeting.webUrl, target: '_blank', rel: 'noopener noreferrer', text: '在 Outlook 中查看',
        }) : null,
      ),
      meeting.followUps.length ? el('ul', { class: 'brief-meeting-follow-ups' },
        ...meeting.followUps.map((item) => el('li', {},
          el('button', {
            type: 'button', class: 'btn-secondary btn-sm',
            text: item.title,
            onClick: () => openWorkItemEvidence(item.id, 'brief'),
          }),
          el('span', { class: 'gov-meta', text: '邮件主题与发件人匹配' }),
        ))) : el('p', { class: 'gov-meta', text: '没有匹配的邮件待办。' }),
    ));
  }
}

function renderBrief({ restoreFocusId = null } = {}) {
  syncBriefControlsUi();
  renderTodayMeetings(state.brief.data.calendar);
  const counts = state.brief.data.counts || {};
  const pendingCount = counts.pending ?? 0;
  const completedCount = counts.completed ?? 0;
  $('count-pending').textContent = String(pendingCount);
  $('count-completed').textContent = String(completedCount);
  $('nav-brief-count').textContent = String(pendingCount);
  renderBriefRunEntry();
  const isFirstRun = !state.sampleData && state.connectionCount === 0;
  $('workspace-onboarding').hidden = !isFirstRun;
  $('sample-mode-banner').hidden = !state.sampleData;
  $('brief-run-link').hidden = isFirstRun || state.governance.briefRuns.length === 0;
  document.querySelector('.brief-controls').hidden = isFirstRun;
  $('brief-search-form').hidden = isFirstRun || state.activeScreen !== 'brief';

  const list = $('brief-list');
  clearNode(list);

  const items = state.brief.data.items || [];
  const groups = state.brief.data.groups || null;

  if (items.length === 0 && isFirstRun) {
    $('brief-calendar').hidden = true;
    return;
  }

  if (items.length === 0) {
    const hasFilter = Boolean(state.brief.q.trim()) || state.brief.status !== 'pending';
    list.appendChild(
      el(
        'div',
        { class: 'empty-state' },
        createJianIllustration(),
        el('h3', { text: hasFilter ? '当前筛选下没有匹配的简报事项' : '尚无待处理的简报事项' }),
        el('p', {
          text: hasFilter
            ? '可以清除搜索关键词或切换到其他状态查看已归档事项。'
            : '已连接的来源还没有生成待处理事项。可以同步来源，或查看覆盖状态。',
        }),
        el(
          'div',
          { class: 'empty-actions' },
          hasFilter
            ? el('button', {
                type: 'button',
                class: 'btn-secondary btn-sm',
                text: '清除筛选与搜索',
                onClick: () => {
                  state.brief.q = '';
                  state.brief.status = 'pending';
                  $('brief-search-input').value = '';
                  $('brief-search-clear').hidden = true;
                  loadBrief();
                },
              })
            : null,
          el('button', {
            type: 'button',
            class: 'btn-primary btn-sm',
            text: '查看来源连接与同步',
            onClick: () => openGovernancePage('connections', $('account-trigger')),
          }),
        ),
      ),
    );
    return;
  }

  const sourceItems = groups && groups.length > 0
    ? groups.flatMap((group) => group.items || [])
    : items;
  const statusRank = {
    pending_verification: 0,
    stale: 0,
    published: 1,
    completed: 2,
    muted: 3,
  };
  const orderedItems = sourceItems
    .map((item, index) => ({ item, index }))
    .sort((left, right) => {
      const rankDelta = (statusRank[left.item.status] ?? 1) - (statusRank[right.item.status] ?? 1);
      return rankDelta || left.index - right.index;
    })
    .map(({ item }) => item);
  for (const item of orderedItems) {
    list.appendChild(renderBriefCard(item));
  }

  if (state.brief.scrollTop > 0) {
    list.scrollTop = state.brief.scrollTop;
    window.scrollTo({ top: state.brief.scrollTop, behavior: 'instant' });
  }
  if (restoreFocusId) {
    const targetCard = list.querySelector(`.brief-item[data-work-item-id="${CSS.escape(restoreFocusId)}"]`);
    targetCard?.focus({ preventScroll: true });
  }
}

// ── Screen 2: Relationships View ──────────────────────────────────────────────
async function loadPeople({ preserveSelected = true } = {}) {
  state.relationships.loading = true;
  try {
    const res = await apiFetch('/api/v1/people');
    const people = res.people || [];
    state.relationships.people = people;
    $('nav-people-count').textContent = String(people.length);
    $('contact-list-count').textContent = String(people.length);

    if (!preserveSelected || !people.some((p) => p.id === state.relationships.selectedPersonId)) {
      state.relationships.selectedPersonId = people[0]?.id || null;
    }

    renderContactList();
    if (state.relationships.selectedPersonId) {
      await loadPersonDetail(state.relationships.selectedPersonId);
    } else {
      renderEmptyPersonDetail();
    }
  } catch (err) {
    if (err.status === 401) return;
    showToast(`加载联系人失败: ${err.message}`, { error: true });
  } finally {
    state.relationships.loading = false;
  }
}

function renderContactList() {
  const container = $('contact-rows');
  clearNode(container);
  const people = state.relationships.people;
  if (people.length === 0) {
    container.appendChild(
      el('p', { class: 'gov-meta', style: 'padding: 12px 8px;', text: '暂无联系人数据' }),
    );
    return;
  }

  const frag = document.createDocumentFragment();
  for (const person of people) {
    const isActive = person.id === state.relationships.selectedPersonId;
    const channelsText = (person.channels || []).map((c) => CHANNEL_LABELS[c] || c).join(' · ');
    const subText = person.openWorkItemCount > 0
      ? `${person.openWorkItemCount} 项待跟进 · ${channelsText || '已归档'}`
      : `${person.messageCount || 0} 条记录 · ${channelsText || '已归档'}`;

    frag.appendChild(
      el(
        'button',
        {
          type: 'button',
          class: `contact-row${isActive ? ' active' : ''}`,
          'aria-pressed': String(isActive),
          dataset: { personId: person.id },
          onClick: () => {
            state.relationships.selectedPersonId = person.id;
            state.relationships.mobileDetailOpen = true;
            $('contact-layout').classList.add('is-detail-open');
            for (const btn of container.querySelectorAll('.contact-row')) {
              const selected = btn.dataset.personId === person.id;
              btn.classList.toggle('active', selected);
              btn.setAttribute('aria-pressed', String(selected));
            }
            loadPersonDetail(person.id);
          },
        },
        el('span', { class: 'avatar', 'aria-hidden': 'true', text: initialsOf(person.display_name) }),
        el(
          'span',
          { class: 'contact-row-text' },
          el('b', { text: person.display_name || person.id }),
          el('span', { class: 'contact-row-sub', text: subText }),
        ),
      ),
    );
  }
  container.appendChild(frag);
}

let personDetailRequestSeq = 0;

async function loadPersonDetail(personId) {
  const reqSeq = ++personDetailRequestSeq;
  try {
    const res = await apiFetch(`/api/v1/people/${encodeURIComponent(personId)}`);
    if (reqSeq !== personDetailRequestSeq) return;
    state.relationships.selectedDetail = res;
    renderPersonDetail(res);
  } catch (err) {
    if (reqSeq !== personDetailRequestSeq || err.status === 401) return;
    showToast(`加载联系人时间线失败: ${err.message}`, { error: true });
  }
}

function renderEmptyPersonDetail() {
  const detailBody = $('contact-detail-body');
  const followup = $('contact-followup');
  clearNode(detailBody);
  clearNode(followup);
  detailBody.appendChild(
    el(
      'div',
      { class: 'empty-state' },
      createJianIllustration(),
      el('h3', { text: '暂无已识别联系人' }),
      el('p', { text: '同步邮件或群聊来源后，BriefDesk 会自动建立联系人档案并汇聚跨渠道时间线。' }),
    ),
  );
}

const CONTACT_RECORD_FIELDS = {
  name: '姓名', en_name: '英文名', nickname: '昵称', remark_name: '备注名',
  company: '公司', corp_name: '企业名称', remark_corp_name: '备注公司',
  organization: '组织', org: '组织', title: '职位', job_title: '职位',
  email: '邮箱', phone: '电话', mobile: '手机号', department: '部门', city: '城市',
  birth_month: '出生年月', birthday: '出生年月', birth_date: '出生年月', date_of_birth: '出生年月',
  open_id: 'Open ID', union_id: 'Union ID', user_id: 'User ID',
};

const CONTACT_BIRTH_FIELDS = ['birth_month', 'birthday', 'birth_date', 'date_of_birth'];

function formatBirthMonth(value) {
  const match = /^(\d{4})[-/](0?[1-9]|1[0-2])(?:[-/](?:0?[1-9]|[12]\d|3[01]))?$/.exec(String(value || '').trim());
  return match && Number(match[1]) > 0 ? `${match[1]} 年 ${Number(match[2])} 月` : '';
}

function renderContactRecord(data) {
  const body = $('contact-record-body');
  clearNode(body);
  const { person, timeline = [] } = data;
  const profile = person.profile || {};
  const identities = person.identities || [];
  const attrs = person.attrs || [];
  const affiliations = person.affiliations || [];
  const connectionById = new Map(state.governance.connections.map(connection => [connection.id, connection]));
  const accountById = new Map(identities.map(identity => [identity.id, identity]));
  const channels = [...new Set(identities.map(identity => CHANNEL_LABELS[identity.channel] || identity.channel).filter(Boolean))];
  const priorityLabels = { high: '高', normal: '普通', low: '低' };

  function valuesFor(types, format = value => value) {
    return [...new Set(attrs.filter(attr => types.includes(attr.type) && attr.authority !== 'inferred')
      .map(attr => format(attr.raw_value ?? attr.norm_value)).filter(Boolean))].join('、');
  }

  function recordFields(entries) {
    return el('dl', { class: 'contact-record-fields' }, entries.map(([label, value]) => el('div', {},
      el('dt', { text: label }), el('dd', { text: value }),
    )));
  }

  const company = profile.companyName || person.employmentCompany ||
    valuesFor(['company', 'corp_name', 'remark_corp_name', 'organization', 'org']);
  const birthMonth = formatBirthMonth(profile.birthMonth) || valuesFor(CONTACT_BIRTH_FIELDS, formatBirthMonth);
  const email = profile.email || valuesFor(['email']) ||
    [...new Set(identities.filter(identity => identity.channel === 'email').map(identity => identity.native_id).filter(Boolean))].join('、');
  const baseFields = [
    ['任职公司', company || '未记录'],
    ['职位', profile.jobTitle || affiliations.find(entry => entry.current)?.title || valuesFor(['title', 'job_title']) || '未记录'],
    ['出生年月', birthMonth || '未记录'],
    ['邮箱', email],
    ['电话', profile.phone || valuesFor(['phone', 'mobile'])],
    ['分类', profile.category],
    ['优先级', priorityLabels[person.priority]],
    ['关联公司', person.company && person.company !== company ? person.company : null],
    ['备注', profile.notes],
  ].filter(([, value]) => value);

  body.appendChild(el('header', { class: 'contact-record-header' },
    el('span', { class: 'avatar', 'aria-hidden': 'true', text: initialsOf(person.display_name) }),
    el('div', {},
      el('h2', { text: person.display_name || '未命名联系人' }),
      channels.length ? el('p', { text: channels.join(' · ') }) : null,
    ),
  ));
  body.appendChild(el('section', { class: 'contact-record-section', 'aria-label': '基本资料' },
    el('h3', { text: '基本资料' }),
    recordFields(baseFields),
    affiliations.length ? el('ul', { class: 'contact-record-employment', 'aria-label': '任职记录' },
      affiliations.map(entry => el('li', {},
        el('strong', { text: entry.company }),
        el('span', { text: [
          entry.title,
          entry.since || entry.until ? `${entry.since || '起始未记录'} 至 ${entry.until || '今'}` : null,
        ].filter(Boolean).join(' · ') }),
      )),
    ) : null,
  ));

  const sources = new Map();
  function sourceFor(id, label, channel) {
    if (!sources.has(id)) {
      const connection = connectionById.get(id);
      sources.set(id, {
        label: connection?.sourceLabel || connection?.displayName || label,
        channel: connection?.channel || channel,
        status: connection?.status,
        coverage: connection?.coverageStatus,
        lastSyncedAt: connection?.lastSyncedAt,
        records: new Set(),
        accounts: new Set(),
        lastAt: null,
      });
    }
    return sources.get(id);
  }
  for (const item of timeline) {
    if (!item.connectionId) continue;
    const source = sourceFor(item.connectionId, item.sourceName || '未命名来源', item.channel);
    source.status ||= item.connectionStatus;
    if (!item.authorized) continue;
    source.records.add(item.nativeId || item.id);
    if (item.occurredAt && (!source.lastAt || item.occurredAt > source.lastAt)) source.lastAt = item.occurredAt;
    if (accountById.has(item.senderIdentityId)) source.accounts.add(item.senderIdentityId);
  }
  for (const attr of attrs) {
    const prefix = 'feishu_directory:';
    if (!attr.source?.startsWith(prefix) || !accountById.has(attr.identity_id)) continue;
    const id = attr.source.slice(prefix.length);
    if (id) sourceFor(id, '飞书通讯录', 'feishu').accounts.add(attr.identity_id);
  }

  const states = { active: '正常', paused: '同步已暂停', revoked: '已撤权', error: '需检查' };
  const coverage = { complete: '完整', partial: '部分', gap: '有缺口', pending: '待同步' };
  body.appendChild(el('section', { class: 'contact-record-section', 'aria-label': '来源与身份' },
    el('h3', { text: '来源与身份' }),
    sources.size ? el('div', { class: 'contact-record-sources' }, [...sources.values()].map(source =>
      el('article', { class: 'contact-record-source' },
        el('h4', { text: source.label }),
        recordFields([
          ['渠道', CHANNEL_LABELS[source.channel] || source.channel],
          ['连接状态', states[source.status]],
          ['同步覆盖', coverage[source.coverage]],
          ['最近同步', source.lastSyncedAt ? formatLocalTime(source.lastSyncedAt) : null],
          ['最近沟通', source.lastAt ? formatLocalTime(source.lastAt) : null],
          ['沟通记录', source.status === 'revoked' ? null : String(source.records.size)],
        ].filter(([, value]) => value)),
      ),
    )) : null,
    identities.length ? el('div', { class: 'contact-record-sources' }, identities.map(identity => {
      const channel = CHANNEL_LABELS[identity.channel] || identity.channel || '渠道';
      const label = identity.channel === 'feishu' && identity.native_id?.startsWith('ou_')
        ? 'Open ID' : identity.channel === 'email' ? '邮箱地址' : '账号 ID';
      const fields = new Map();
      function remember(key, value) {
        if (!value) return;
        if (!fields.has(key)) fields.set(key, new Set());
        fields.get(key).add(value);
      }
      remember(label, identity.native_id);
      remember('来源姓名', identity.display_name === identity.native_id ? '' : identity.display_name);
      for (const attr of attrs) {
        if (attr.identity_id !== identity.id || !Object.hasOwn(CONTACT_RECORD_FIELDS, attr.type)) continue;
        const raw = attr.raw_value ?? attr.norm_value;
        const value = CONTACT_BIRTH_FIELDS.includes(attr.type) ? formatBirthMonth(raw) : raw;
        if (value) remember(CONTACT_RECORD_FIELDS[attr.type], attr.authority === 'inferred' ? `${value}（推断）` : value);
      }
      const sourceNames = [...sources.values()].filter(source => source.accounts.has(identity.id)).map(source => source.label);
      if (sourceNames.length) remember('关联来源', [...new Set(sourceNames)].join('、'));
      return el('article', { class: 'contact-record-source' },
        el('h4', { text: `${channel}身份` }),
        recordFields([...fields].map(([key, values]) => [key, [...values].join('、')])),
      );
    })) : null,
    !sources.size && !identities.length ? el('p', { class: 'gov-meta', text: '暂无关联来源。' }) : null,
  ));
}

let contactRecordRequest = 0;

async function openContactRecord(personId, { pushHistory = true, data = null } = {}) {
  if (!personId) return;
  const request = ++contactRecordRequest;
  state.relationships.recordPersonId = personId;
  state.relationships.selectedPersonId = personId;
  switchScreen('contact-record', { pushHistory });
  const body = $('contact-record-body');
  clearNode(body);
  body.appendChild(el('p', { class: 'gov-meta', role: 'status', text: '正在读取联系人资料…' }));
  if (pushHistory) $('topbar-title').focus({ preventScroll: true });
  try {
    const result = data || await apiFetch(`/api/v1/people/${encodeURIComponent(personId)}`);
    if (request !== contactRecordRequest || state.activeScreen !== 'contact-record') return;
    state.relationships.selectedPersonId = result.person.id;
    renderContactRecord(result);
  } catch (error) {
    if (error.status === 401 || request !== contactRecordRequest || state.activeScreen !== 'contact-record') return;
    clearNode(body);
    body.appendChild(el('p', {
      class: 'gov-meta', role: 'status',
      text: error.status === 404 ? '这位联系人可能已被移除。' : '暂时无法读取联系人资料。',
    }));
  }
}

function renderPersonDetail(data) {
  const detailBody = $('contact-detail-body');
  const followup = $('contact-followup');
  clearNode(detailBody);
  clearNode(followup);

  const person = data.person || {};
  const timeline = data.timeline || [];
  const projects = data.projects || [];
  const workItems = data.workItems || [];
  const relatedPeople = data.relatedPeople || [];
  const sourceNotices = data.sourceNotices || [];

  const identities = person.identities || [];
  const emailIdent = identities.find(identity => identity.channel === 'email');
  const channelLabels = [...new Set(identities.map(identity => CHANNEL_LABELS[identity.channel] || identity.channel))]
    .filter(Boolean).join(' · ');

  detailBody.appendChild(
    el(
      'div',
      { class: 'contact-profile' },
      el(
        'div',
        { class: 'contact-profile-main' },
        el('span', { class: 'avatar', 'aria-hidden': 'true', text: initialsOf(person.display_name) }),
        el(
          'div',
          {},
          el('h2', { text: person.display_name || '未命名联系人' }),
          el(
            'div',
            { class: 'contact-profile-meta' },
            person.company ? el('span', { text: person.company }) : null,
            emailIdent ? el('span', { text: emailIdent.native_id }) : null,
            channelLabels ? el('span', { text: channelLabels }) : null,
          ),
        ),
      ),
      el('div', { class: 'source-actions contact-profile-actions' },
        el('button', { type: 'button', class: 'btn-secondary btn-sm', id: 'contact-record-open',
          text: '查看资料', onClick: () => openContactRecord(person.id, { data }) }),
        el('span', {
          class: `status-badge ${workItems.some((w) => w.status === 'published' || w.status === 'pending_verification') ? 'tone-priority' : 'tone-neutral'}`,
          text: workItems.length > 0 ? `${workItems.length} 条关联事项` : '无待办事项',
        }),
      ),
    ),
  );

  // Associations
  detailBody.appendChild(
    el(
      'div',
      { class: 'contact-associations' },
      el(
        'div',
        {},
        el('h3', { text: '关联项目' }),
        el(
          'div',
          { class: 'chip-list' },
          projects.length
            ? projects.map((pr) =>
                el(
                  'button',
                  {
                    type: 'button',
                    class: 'association-chip is-project',
                    onClick: () => {
                      state.brief.groupBy = 'project';
                      state.brief.q = pr.name;
                      $('brief-search-input').value = pr.name;
                      $('brief-search-clear').hidden = false;
                      switchScreen('brief');
                      loadBrief();
                    },
                  },
                  svgIcon('i-project', 12, 12),
                  el('span', { text: pr.name }),
                ),
              )
            : el('span', { class: 'gov-meta', text: '暂无关联项目' }),
        ),
      ),
      el(
        'div',
        {},
        el('h3', { text: '相关联系人' }),
        el(
          'div',
          { class: 'chip-list' },
          relatedPeople.length
            ? relatedPeople.map((rp) =>
                el(
                  'button',
                  {
                    type: 'button',
                    class: 'association-chip is-person',
                    onClick: () => {
                      state.relationships.selectedPersonId = rp.id;
                      renderContactList();
                      loadPersonDetail(rp.id);
                    },
                  },
                  svgIcon('i-people', 12, 12),
                  el('span', { text: rp.displayName }),
                ),
              )
            : el('span', { class: 'gov-meta', text: '暂无同项目/同公司联系人' }),
        ),
      ),
    ),
  );

  // Source Notices (missing / unauthorized / coverage gap)
  if (sourceNotices.length > 0) {
    const noticeBox = el('div', { class: 'contact-notices' });
    for (const notice of sourceNotices) {
      const isErr = notice.type === 'unauthorized';
      noticeBox.appendChild(
        el(
          'div',
          { class: `inline-alert ${isErr ? 'inline-alert-error' : 'inline-alert-warn'}` },
          el('span', { text: notice.message }),
        ),
      );
    }
    detailBody.appendChild(noticeBox);
  }

  // Reverse-Chronological Timeline
  const timelineWrap = el('div', { class: 'contact-timeline', 'aria-label': '跨渠道沟通时间线' });
  if (timeline.length === 0) {
    timelineWrap.appendChild(el('p', { class: 'gov-meta', text: '暂无该联系人的沟通记录。' }));
  } else {
    for (const entry of timeline) {
      const restricted = entry.availability === 'unauthorized' || !entry.authorized;
      const missing = entry.availability === 'missing';
      const chLabel = CHANNEL_LABELS[entry.channel] || entry.channel;

      timelineWrap.appendChild(
        el(
          'article',
          {
            class: `timeline-item${restricted ? ' is-restricted' : ''}${missing ? ' is-missing' : ''}`,
          },
          el('span', { class: 'timeline-channel-badge', text: chLabel.slice(0, 2) }),
          el(
            'div',
            { class: 'timeline-body' },
            el(
              'div',
              { class: 'timeline-meta' },
              el('b', { text: entry.subject || entry.conversationName || `${entry.sourceName} · ${chLabel}` }),
              el('time', {
                datetime: entry.occurredAt,
                title: entry.occurredAt,
                text: formatLocalTime(entry.occurredAt),
              }),
            ),
            restricted || missing
              ? el('p', { class: 'timeline-notice-text', text: entry.availabilityNotice || '来源受限或缺失' })
              : entry.summary
                ? el('p', {
                    class: 'timeline-summary',
                    text: entry.channel === 'feishu' ? normalizeSourceDisplayText(entry.summary) : entry.summary,
                  })
                : null,
            entry.attachmentNotice
              ? el('p', { class: 'gov-meta', style: 'margin-top:4px;', text: entry.attachmentNotice })
              : null,
            el(
              'div',
              { class: 'timeline-footer' },
              el('span', { class: 'gov-meta', text: `来源：${entry.sourceName}` }),
              entry.availabilityNotice && !restricted && !missing
                ? el('span', { class: 'gov-meta', text: entry.availabilityNotice })
                : null,
              entry.canOpenOriginal && safeHttpUrl(entry.externalUrl)
                ? el('a', {
                    class: 'timeline-link-btn',
                    href: safeHttpUrl(entry.externalUrl),
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    text: '查看原文',
                  })
                : null,
              (entry.relatedWorkItems || []).map((wi) =>
                el('button', {
                  type: 'button',
                  class: 'timeline-link-btn',
                  text: `判断依据: ${wi.title}`,
                  onClick: () => openWorkItemEvidence(wi.id, 'relationships'),
                }),
              ),
            ),
          ),
        ),
      );
    }
  }
  detailBody.appendChild(timelineWrap);

  // Follow-up Next Step Column
  const primaryWi =
    workItems.find((w) => w.status === 'published' || w.status === 'pending_verification') ||
    workItems[0] ||
    null;
  const cand = primaryWi?.candidate || {};
  const reasons = [
    ...(cand.conflictNotes || []),
    ...(cand.unknowns || []),
    ...(cand.strategy ? [cand.strategy] : []),
  ];

  followup.appendChild(
    el(
      'div',
      { class: 'followup-header' },
      el('span', { class: 'followup-label' }, el('i'), el('span', { text: '下一步建议' })),
      el(
        'button',
        {
          type: 'button',
          class: 'btn-secondary btn-sm icon-label',
          onClick: () => openCalendarModal(primaryWi, person),
        },
        svgIcon('i-calendar', 13, 13),
        el('span', { text: '加入日历' }),
      ),
    ),
  );

  if (primaryWi) {
    followup.appendChild(el('h3', { text: cand.recommendation || primaryWi.title }));
    followup.appendChild(el('p', { text: cand.nextStep || primaryWi.summary }));
    if (cand.suggestedFollowupTime || cand.customerDeadline) {
      followup.appendChild(
        el('p', {
          class: 'gov-meta tabular-nums',
          text: [
            cand.suggestedFollowupTime ? `建议时间：${cand.suggestedFollowupTime}` : null,
            cand.customerDeadline ? `对方期限：${cand.customerDeadline}` : null,
          ]
            .filter(Boolean)
            .join(' · '),
        }),
      );
    }
    if (reasons.length > 0) {
      followup.appendChild(
        el(
          'div',
          { class: 'followup-reasons' },
          el('h4', { text: '判断理由与待核实项' }),
          el('ul', {}, reasons.map((r) => el('li', { text: r }))),
        ),
      );
    }
    followup.appendChild(
      el(
        'button',
        {
          type: 'button',
          class: 'btn-primary btn-sm',
          text: '查看判断依据',
          onClick: () => openWorkItemEvidence(primaryWi.id, 'relationships'),
        },
      ),
    );
  } else {
    followup.appendChild(el('h3', { text: '暂无待处理跟进建议' }));
    followup.appendChild(el('p', { text: '该联系人当前没有未完成的简报事项，如有新沟通将在下次同步后自动分析。' }));
  }
}

// ── Screen 3: Evidence & Drafts View ──────────────────────────────────────────
async function openWorkItemEvidence(workItemId, returnTo = 'brief', { pushHistory = true } = {}) {
  state.evidenceReturnTo = returnTo;
  state.evidence.workItemId = workItemId;
  state.evidence.item = null;
  state.evidence.activeCitationIdx = 0;
  state.evidence.activePane = 'summary';
  state.evidence.draftOpen = false;
  $('draft-drawer').hidden = true;
  $('draft-backdrop').hidden = true;

  switchScreen('evidence', { pushHistory });
  clearNode($('trace-conclusion'));
  clearNode($('trace-sources-body'));
  $('trace-conclusion').appendChild(el('p', { class: 'gov-meta', text: '正在加载判断依据与授权原文...' }));

  try {
    const res = await apiFetch(`/api/v1/work-items/${encodeURIComponent(workItemId)}`);
    state.evidence.item = res.item;
    updateNavigationChrome();
    renderEvidenceView();
  } catch (err) {
    if (err.status === 401) return;
    clearNode($('trace-conclusion'));
    $('trace-conclusion').appendChild(
      el('div', { class: 'inline-alert inline-alert-error', text: `加载判断依据失败: ${err.message}` }),
    );
    showToast(`加载判断依据失败: ${err.message}`, { error: true });
  }
}

function buildHighlightedSourceParagraph(originalText, quotes, activeQuote = '') {
  const p = el('p', { class: 'watch-source-body' });
  if (!originalText) {
    p.textContent = originalText || '';
    return { node: p, matchedQuotes: 0 };
  }

  const intervals = [];
  for (const quote of [...new Set(quotes.filter(Boolean))]) {
    let from = 0;
    while (from < originalText.length) {
      const index = originalText.indexOf(quote, from);
      if (index === -1) break;
      intervals.push({ index, end: index + quote.length, quote });
      from = index + Math.max(quote.length, 1);
    }
  }
  intervals.sort((left, right) => left.index - right.index || right.end - left.end);

  const accepted = [];
  for (const interval of intervals) {
    if (accepted.some((existing) => interval.index < existing.end && interval.end > existing.index)) continue;
    accepted.push(interval);
  }

  if (accepted.length === 0) {
    p.textContent = originalText;
    return { node: p, matchedQuotes: 0 };
  }

  let cursor = 0;
  for (const interval of accepted) {
    if (interval.index > cursor) {
      p.appendChild(document.createTextNode(originalText.slice(cursor, interval.index)));
    }
    p.appendChild(el('mark', {
      class: interval.quote === activeQuote ? 'active-quote' : 'source-quote',
      dataset: { sourceQuote: interval.quote },
      text: originalText.slice(interval.index, interval.end),
    }));
    cursor = interval.end;
  }
  if (cursor < originalText.length) p.appendChild(document.createTextNode(originalText.slice(cursor)));
  return { node: p, matchedQuotes: accepted.length };
}

function documentLinkForCitation(evidence, value) {
  if (evidence.channel !== 'feishu') return null;
  const normalized = normalizeSourceDisplayText(value || '').trim();
  const links = extractFeishuDocumentLinks(normalized);
  if (links.length !== 1) return null;
  if (normalized.replace(/[.。!！?？]+$/u, '') !== links[0].url) return null;
  const metadata = (evidence.documentLinks || []).find((entry) => entry.url === links[0].url);
  return { ...links[0], ...(metadata || {}) };
}

function evidenceContextLabel(evidence) {
  const channelLabel = CHANNEL_LABELS[evidence.channel] || evidence.channel || '';
  if (!evidence.authorized || evidence.availability === 'unauthorized' || evidence.availability === 'missing') {
    return channelLabel || '授权原文';
  }
  const metadata = evidence.metadata && typeof evidence.metadata === 'object' ? evidence.metadata : {};
  const senderName = evidence.sender?.displayName || '';
  const namedContext = evidence.conversationName
    || metadata.chatName
    || metadata.chat_name
    || metadata.roomName
    || metadata.room_name
    || metadata.subject
    || '';
  const chatMode = String(metadata.chatMode || metadata.chat_mode || '').toLowerCase();
  if (['p2p', 'direct', 'single'].includes(chatMode)) {
    return senderName || namedContext || channelLabel || '授权原文';
  }
  if (['group', 'topic', 'multi'].includes(chatMode)) {
    return namedContext || (evidence.channel === 'feishu' ? '飞书群聊'
      : evidence.channel === 'wecom' ? '企业微信群聊' : channelLabel) || '授权原文';
  }
  return namedContext
    || senderName
    || channelLabel
    || '授权原文';
}

function evidenceCitationSourceText(evidence) {
  const context = evidenceContextLabel(evidence);
  const channelLabel = CHANNEL_LABELS[evidence.channel] || evidence.channel || '';
  const parts = [context];
  const senderName = evidence.sender?.displayName || '';
  if (senderName && senderName !== context) parts.push(senderName);
  const genericContext = [
    channelLabel,
    `${channelLabel}群聊`,
    `${channelLabel}会话`,
  ].includes(context);
  if (channelLabel && !genericContext) parts.push(channelLabel);
  parts.push(formatLocalTime(evidence.occurredAt));
  return parts.join(' · ');
}

function evidenceAttachmentLabels(evidence) {
  const raw = evidence.metadata?.attachments;
  if (!Array.isArray(raw)) return [];
  const labels = raw.map((item) => {
    if (typeof item === 'string') return item.trim();
    if (!item || typeof item !== 'object') return '';
    const candidate = String(item.filename || item.name || item.title || item.originalName || '').trim();
    const internalKey = item.fileKey || item.file_key || item.imageKey || item.image_key || '';
    const safeName = candidate && candidate !== internalKey && !/^(?:file|img|image|media)_[a-zA-Z0-9_-]{12,}$/i.test(candidate)
      ? candidate
      : '';
    if (safeName) return safeName;
    const type = String(item.contentType || item.msgType || item.mimeType || item.type || '').toLowerCase();
    if (type.includes('image')) return '图片附件';
    if (type.includes('audio')) return '语音附件';
    if (type.includes('video') || type === 'media') return '视频附件';
    if (type.includes('pdf')) return 'PDF 附件';
    return '文件附件';
  }).filter(Boolean);
  return [...new Set(labels)];
}

function renderEvidenceView() {
  const item = state.evidence.item;
  if (!item) return;

  const conclusionPane = $('trace-conclusion');
  const sourcesBody = $('trace-sources-body');
  clearNode(conclusionPane);
  clearNode(sourcesBody);

  const traceLayout = $('trace-layout');
  traceLayout.dataset.activePane = state.evidence.activePane;
  $('evidence-tab-summary').classList.toggle('active', state.evidence.activePane === 'summary');
  $('evidence-tab-summary').setAttribute('aria-selected', String(state.evidence.activePane === 'summary'));
  $('evidence-tab-sources').classList.toggle('active', state.evidence.activePane === 'sources');
  $('evidence-tab-sources').setAttribute('aria-selected', String(state.evidence.activePane === 'sources'));

  const candidate = item.candidate || {};
  const statusMeta = WORK_ITEM_STATUS[item.status] || { label: item.status, tone: 'tone-neutral' };
  const evidenceList = item.evidence || [];
  const activeCite = evidenceList[state.evidence.activeCitationIdx] || evidenceList[0] || null;
  const sources = new Map();
  evidenceList.forEach((citation, index) => {
    const key = citation.sourceVersionId || citation.id;
    if (!sources.has(key)) sources.set(key, []);
    sources.get(key).push({ citation, index });
  });

  // Left Column: Summary, Review Notes, Citations and Decision Actions
  const conclusionTop = el('div', { class: 'trace-conclusion-top' });
  conclusionTop.appendChild(
    el(
      'div',
      { class: 'trace-panel-heading' },
      el('span', { class: 'gov-meta', text: '行动建议' }),
      el('span', { class: `status-badge promise-badge ${statusMeta.tone}`, text: statusMeta.label }),
    ),
  );
  conclusionTop.appendChild(el('h2', { text: candidate.recommendation || item.title }));
  if (item.summary) {
    conclusionTop.appendChild(el('p', { class: 'trace-summary-text', text: item.summary }));
  }

  const riskLabels = {
    external_commitment: '涉及外部承诺，需要先核实',
    unresolved_unknowns: '关键事实尚未确认',
    cross_source_conflict: '不同来源的信息存在冲突',
    missing_source: '来源覆盖存在缺口',
  };
  const reviewNotes = [
    ...(candidate.conflictNotes || []),
    ...(candidate.unknowns || []),
    item.review?.verificationAction,
  ].filter((note, index, notes) => note && notes.indexOf(note) === index);
  if (reviewNotes.length) {
    conclusionTop.appendChild(
      el('ul', { class: 'trace-report-findings', 'aria-label': '待核实点' },
        ...reviewNotes.map((note) => el('li', { text: note }))),
    );
  }

  const objectLabel = [
    item.person_name || candidate.person,
    item.project_name || candidate.project,
    item.companyName,
  ].filter(Boolean).join(' · ');
  const attentionReason = candidate.attentionReason ||
    candidate.conflictNotes?.[0] ||
    candidate.unknowns?.[0] ||
    (candidate.riskTriggers || []).map((trigger) => riskLabels[trigger] || trigger).join('；');
  const context = [
    ['对象', objectLabel],
    ['原因', attentionReason],
    ['下一步建议', candidate.nextStep || item.review?.verificationAction],
  ].filter(([, value]) => value);
  if (context.length) conclusionTop.appendChild(el('dl', { class: 'trace-meta-grid is-three-up' },
    ...context.map(([label, value]) => el('div', {}, el('dt', { text: label }), el('dd', { text: value }))),
  ));
  conclusionPane.appendChild(conclusionTop);

  const noteInput = el('input', {
    type: 'text',
    class: 'decision-note-input',
    placeholder: '补充说明（可选）',
    'aria-label': '处理说明',
    value: state.evidence.decisionNotes.get(item.id) || '',
    onInput: (event) => state.evidence.decisionNotes.set(item.id, event.currentTarget.value),
  });
  const needsVerification = ['pending_verification', 'stale'].includes(item.status) ||
    (candidate.unknowns || []).length > 0 ||
    Boolean(item.review?.verificationAction);
  const primaryAction = needsVerification ? 'verify'
    : item.status === 'published' ? 'proceed' : null;
  const decisionLabel = (action) => DECISION_ACTIONS.find((decision) => decision.action === action)?.label || '已记录';
  const makeDecisionButton = (decision) => el('button', {
    type: 'button',
    class: decision.action === primaryAction ? 'btn-primary btn-sm' : 'btn-secondary btn-sm',
    text: decision.label,
    onClick: async (event) => {
      const buttons = decisionBox.querySelectorAll('button');
      buttons.forEach((button) => { button.disabled = true; });
      const idempotencyKey = `ui-${item.id}-${decision.action}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      try {
        const result = await apiFetch(`/api/v1/work-items/${encodeURIComponent(item.id)}/decisions`, {
          method: 'POST',
          headers: { 'Idempotency-Key': idempotencyKey },
          body: JSON.stringify({ action: decision.action, note: noteInput.value.trim(), idempotencyKey }),
        });
        state.evidence.decisionNotes.delete(item.id);
        showToast(`已记录「${decision.label}」 · ${WORK_ITEM_STATUS[result.workItemStatus]?.label || result.workItemStatus}`);
        if (state.activeScreen === 'evidence' && state.evidence.workItemId === item.id) {
          await openWorkItemEvidence(item.id, state.evidenceReturnTo, { pushHistory: false });
        }
        loadBrief();
      } catch (error) {
        if (error.status !== 401) showToast('记录失败，请重试。', { error: true });
        event.target.focus();
      } finally {
        buttons.forEach((button) => { button.disabled = false; });
      }
    },
  });
  const decisionBody = el(
    'div',
    { class: 'decision-panel-body' },
    noteInput,
    el(
      'div',
      { class: 'decision-actions' },
      [...DECISION_ACTIONS]
        .sort((left, right) => Number(right.action === primaryAction) - Number(left.action === primaryAction))
        .map(makeDecisionButton),
    ),
  );
  const decisionBox = el(
    'details',
    { class: 'decision-panel' },
    el(
      'summary',
      { class: 'decision-panel-summary' },
      el(
        'span',
        { class: 'decision-panel-title' },
        el('strong', { text: '处理这件事' }),
        el('span', { class: 'gov-meta', text: '记下下一步，或标记完成、静音' }),
      ),
      svgIcon('i-chevron', 13, 13),
    ),
    decisionBody,
  );

  if ((item.decisions || []).length > 0) {
    const latest = item.decisions[0];
    decisionBody.appendChild(
      el('p', {
        class: 'gov-meta tabular-nums',
        text: `上次处理：${decisionLabel(latest.action)}${latest.note ? ` · ${latest.note}` : ''} · ${formatLocalTime(latest.created_at)}`,
      }),
    );
  }

  // Citations list
  conclusionPane.appendChild(
    el(
      'div',
      { class: 'citation-heading', 'aria-label': `关键引用 ${evidenceList.length} 条，来自 ${sources.size} 份原文` },
      '关键引用',
      el('span', { text: String(evidenceList.length) }),
    ),
  );

  const citeList = el('div', { class: 'trace-citation-list' });
  evidenceList.forEach((ev, idx) => {
    const active = idx === state.evidence.activeCitationIdx;
    const isUnauthorized = !ev.authorized || ev.availability === 'unauthorized';
    const citationDocument = isUnauthorized ? null : documentLinkForCitation(ev, ev.quote);
    const quoteText = isUnauthorized
      ? '受限原文引用已隐藏（未授权或已撤权）'
      : citationDocument?.title || normalizeSourceDisplayText(ev.quote || '') || '（无引文片段）';

    citeList.appendChild(
      el(
        'button',
        {
          type: 'button',
          class: `citation citation-card${active ? ' active' : ''}`,
          'aria-pressed': String(active),
          onClick: () => {
            state.evidence.activeCitationIdx = idx;
            state.evidence.activePane = 'sources';
            renderEvidenceView();
            const target = sourcesBody.querySelector(`[data-evidence-indices~="${idx}"]`);
            target?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          },
        },
        el('span', { class: 'citation-index tabular-nums', text: String(idx + 1).padStart(2, '0') }),
        el(
          'span',
          { class: 'citation-copy' },
          el('span', {
            class: 'citation-quote',
            text: quoteText,
            title: citationDocument?.title ? citationDocument.url : undefined,
          }),
          el('span', {
            class: 'citation-source tabular-nums',
            text: evidenceCitationSourceText(ev),
          }),
        ),
        svgIcon('i-chevron', 13, 13),
      ),
    );
  });
  conclusionPane.appendChild(citeList);
  conclusionPane.appendChild(decisionBox);

  // Right Column: Original Sources & Draft Trigger
  const draftActionAllowed = shouldOfferReplyDraft(item) || hasReusableSavedDraft(item);
  const draftSourceKey = draftActionAllowed
    ? [...sources.entries()]
        .filter(([, entries]) => isAuthorizedReplySource(entries[0]?.citation))
        .sort((left, right) => (
          Date.parse(right[1][0].citation.occurredAt || 0) -
          Date.parse(left[1][0].citation.occurredAt || 0)
        ))[0]?.[0]
    : null;
  let draftButtonAssigned = false;
  const makeDraftButton = () => {
    const primary = !draftButtonAssigned;
    draftButtonAssigned = true;
    return el(
      'button',
      {
        type: 'button',
        class: 'watch-source-draft source-draft-action icon-label',
        ...(primary ? { id: 'open-draft-btn' } : {}),
        'aria-expanded': String(state.evidence.draftOpen),
        'aria-controls': 'draft-drawer',
        onClick: (evt) => openDraftDrawer(evt.currentTarget),
      },
      svgIcon('i-spark', 11, 11),
      el('span', { text: item.draft?.content ? '编辑回复草稿' : 'AI 生成回复' }),
    );
  };

  const sourceList = [...sources.values()].map((entries) => entries[0].citation);
  const channels = [...new Set(sourceList.map((source) => source.channel).filter(Boolean))];
  const paneLabel = channels.length > 0
    ? channels.map((channel) => CHANNEL_LABELS[channel] || channel).join('、')
    : '授权原文';
  const paneIcon = channels.length === 1 && channels[0] === 'email' ? 'i-mail' : 'i-evidence';
  sourcesBody.appendChild(
    el(
      'div',
      { class: 'email-toolbar' },
      el(
        'div',
        { class: 'email-source icon-label' },
        svgIcon(paneIcon, 18, 18),
        el('span', { text: paneLabel }),
      ),
      el('span', {
        class: 'email-toolbar-count tabular-nums',
        text: `${sources.size} 份原文`,
      }),
    ),
  );

  if (evidenceList.length === 0) {
    sourcesBody.appendChild(
      el(
        'div',
        { class: 'empty-state' },
        el('h3', { text: '暂无可展示原文' }),
        el('p', { text: '该事项尚未绑定可访问的原文版本。' }),
      ),
    );
  } else {
    for (const [sourceKey, entries] of sources) {
      const ev = entries[0].citation;
      const evidenceIndices = entries.map(({ index }) => index);
      const isActive = activeCite && entries.some(({ index }) => index === state.evidence.activeCitationIdx);
      const isUnauthorized = !ev.authorized || ev.availability === 'unauthorized';
      const isMissing = ev.availability === 'missing';
      const sourceTitle = evidenceContextLabel(ev);

      if (isUnauthorized) {
        sourcesBody.appendChild(
          el(
            'section',
            {
              class: `watch-source-excerpt is-${ev.channel} is-unauthorized${isActive ? ' is-active' : ''}`,
              dataset: { evidenceIndices: evidenceIndices.join(' '), sourceKey },
            },
            el(
              'div',
              { class: 'watch-source-heading' },
              el('div', { class: 'watch-source-title' }, el('h3', { text: sourceTitle })),
              el('div', { class: 'watch-source-meta' },
                el('div', { class: 'watch-source-primary' },
                  el('time', { class: 'tabular-nums', datetime: ev.occurredAt, text: formatLocalTime(ev.occurredAt) }),
                  el('span', { class: 'status-badge tone-error', text: '未授权 / 已撤权' }),
                ),
              ),
            ),
            el('p', {
              class: 'timeline-notice-text',
              text: ev.availabilityNotice || '该来源未授权或已被撤权，受限原文及引文已按保密边界隐藏。',
            }),
          ),
        );
        continue;
      }

      if (isMissing) {
        sourcesBody.appendChild(
          el(
            'section',
            {
              class: `watch-source-excerpt is-${ev.channel} is-missing${isActive ? ' is-active' : ''}`,
              dataset: { evidenceIndices: evidenceIndices.join(' '), sourceKey },
            },
            el(
              'div',
              { class: 'watch-source-heading' },
              el('div', { class: 'watch-source-title' }, el('h3', { text: sourceTitle })),
              el('div', { class: 'watch-source-meta' },
                el('div', { class: 'watch-source-primary' },
                  el('time', { class: 'tabular-nums', datetime: ev.occurredAt, text: formatLocalTime(ev.occurredAt) }),
                  el('span', { class: 'status-badge tone-error', text: '原文缺失' }),
                ),
              ),
            ),
            el('p', {
              class: 'timeline-notice-text',
              text: ev.availabilityNotice || '原文文件缺失或定位失效，仅保留已授权引用。',
            }),
            entries.some(({ citation }) => citation.quote)
              ? el(
                  'ul',
                  { class: 'source-quote-list' },
                  ...entries
                    .map(({ citation }) => citation.quote)
                    .filter(Boolean)
                    .map((quote) => el('li', {}, el('blockquote', { class: 'watch-source-body', text: quote }))),
                )
              : null,
          ),
        );
        continue;
      }

      const quotes = entries.map(({ citation }) => citation.quote).filter(Boolean);
      const activeQuote = entries.find(({ index }) => index === state.evidence.activeCitationIdx)?.citation.quote || '';
      const displayOriginalText = ev.channel === 'feishu'
        ? normalizeSourceDisplayText(ev.originalText || '')
        : (ev.originalText || '');
      const displayQuotes = ev.channel === 'feishu'
        ? quotes.map((quote) => normalizeSourceDisplayText(quote)).filter(Boolean)
        : quotes;
      const displayActiveQuote = ev.channel === 'feishu'
        ? normalizeSourceDisplayText(activeQuote)
        : activeQuote;
      const documentLinks = ev.channel === 'feishu'
        ? extractFeishuDocumentLinks(displayOriginalText).map((link) => ({
            ...link,
            ...((ev.documentLinks || []).find((entry) => entry.url === link.url) || {}),
            url: link.url,
          }))
        : [];
      const isOnlyDocumentLink = documentLinks.length === 1
        && displayOriginalText.trim() === documentLinks[0].url;
      const attachmentLabels = evidenceAttachmentLabels(ev);
      const isOnlyAttachmentSummary = attachmentLabels.length > 0
        && /^\[飞书(?:文件|图片|语音|视频|表情)(?:: [^\]]+)?\]$/u.test(displayOriginalText.trim());
      const { node: bodyNode, matchedQuotes } = buildHighlightedSourceParagraph(
        displayOriginalText,
        displayQuotes,
        displayActiveQuote,
      );
      const senderName = ev.sender?.displayName || item.person_name || candidate.person || '';
      const rawRecipients = ev.metadata?.to;
      const recipientLabel = Array.isArray(rawRecipients)
        ? rawRecipients.map((value) => {
            if (typeof value === 'string') return value;
            return value?.name || value?.address || value?.value || '';
          }).filter(Boolean).join('、')
        : typeof rawRecipients === 'string' ? rawRecipients : '';
      const isEmailChannel = ['email', 'msgraph'].includes(ev.channel) || /邮箱|mail/i.test(ev.sourceName || '');
      const preview = [];
      if (isEmailChannel) {
        if (senderName || recipientLabel) {
          preview.push(
            el(
              'div',
              { class: 'watch-email-meta icon-label' },
              svgIcon('i-mail', 13, 13),
              el('div', {},
                senderName ? el('b', { text: senderName }) : null,
                recipientLabel ? el('span', { text: `→ ${recipientLabel}` }) : null,
              ),
            ),
          );
        }
        if (ev.metadata?.subject && String(ev.metadata.subject) !== sourceTitle) {
          preview.push(el('div', { class: 'watch-email-subject', text: String(ev.metadata.subject) }));
        }
      } else {
        const contextLabel = senderName && senderName !== sourceTitle ? senderName : '';
        if (contextLabel) preview.push(el('div', { class: 'watch-source-context', text: contextLabel }));
      }
      if (!isOnlyDocumentLink && !isOnlyAttachmentSummary) preview.push(bodyNode);
      if (matchedQuotes < quotes.length) {
        preview.push(el('p', {
          class: 'watch-source-match-warn',
          text: '部分引文未能在原文中精确匹配，已保留完整原文供核对。',
        }));
      }
      for (const link of documentLinks) {
        preview.push(
          el(
            'a',
            {
              class: 'watch-source-doc-link',
              href: link.url,
              target: '_blank',
              rel: 'noopener noreferrer',
              title: link.title ? `打开原文：${link.title}` : `打开原文：${link.url}`,
            },
            svgIcon('i-evidence', 18, 18),
            el(
              'span',
              { class: 'watch-source-doc-copy' },
              link.title ? el('span', { class: 'watch-source-doc-type', text: link.label }) : null,
              el('strong', { text: link.title || link.label }),
              link.title ? null : el('span', { class: 'watch-source-doc-url', text: link.url }),
            ),
            el(
              'span',
              { class: 'watch-source-doc-action' },
              el('span', { text: '打开原文' }),
              svgIcon('i-external-link', 13, 13),
            ),
          ),
        );
      }
      if (attachmentLabels.length) {
        preview.push(
          el(
            'div',
            { class: 'watch-source-attachments', 'aria-label': `附件 ${attachmentLabels.length} 个` },
            ...attachmentLabels.map((label) => el(
              'span',
              { class: 'watch-source-attachment icon-label', title: `附件：${label}` },
              svgIcon('i-paperclip', 13, 13),
              el('span', { text: label }),
            )),
          ),
        );
      }
      sourcesBody.appendChild(
        el(
          'section',
          {
            class: `watch-source-excerpt is-${ev.channel}${isActive ? ' is-active' : ''}`,
            dataset: { evidenceIndices: evidenceIndices.join(' '), sourceKey },
          },
          el(
            'div',
            { class: 'watch-source-heading' },
            el('div', { class: 'watch-source-title' }, el('h3', { text: sourceTitle })),
            el(
              'div',
              { class: 'watch-source-meta' },
              el(
                'div',
                { class: 'watch-source-primary' },
                el('time', { class: 'tabular-nums', datetime: ev.occurredAt, text: formatLocalTime(ev.occurredAt) }),
              ),
              draftSourceKey === sourceKey ? makeDraftButton() : null,
            ),
          ),
          el('div', { class: 'watch-source-preview' }, ...preview),
        ),
      );
    }
  }
}

// ── Draft Drawer ──────────────────────────────────────────────────────────────
function buildSuggestedDraft(item) {
  const cand = item.candidate || {};
  const person = item.person_name || cand.person || '您好';
  const subject = item.project_name || cand.project || item.title;
  return [
    `Hi ${person}，`,
    '',
    `关于「${subject}」的跟进沟通已收到。`,
    cand.nextStep ? `目前我们的初步安排是：${cand.nextStep}` : '',
    cand.strategy ? `补充说明：${cand.strategy}` : '',
    '',
    '如有需要补充或调整的地方，请随时告诉我。',
  ]
    .filter((line, i, arr) => line !== '' || (arr[i - 1] !== '' && i < arr.length - 1))
    .join('\n');
}

function openDraftDrawer(triggerBtn) {
  const item = state.evidence.item;
  if (!item) return;
  state.evidence.draftTriggerEl = triggerBtn || $('open-draft-btn');
  state.evidence.draftOpen = true;

  const buffered = state.evidence.draftDirtyByItem.get(item.id);
  const persisted = item.draft?.redacted ? '' : (item.draft?.content ?? '');
  $('draft-textarea').value = buffered !== undefined ? buffered : persisted;
  $('draft-copy-label').textContent = '复制';
  $('draft-status-text').textContent = '';
  $('draft-sync-hint').textContent = item.draft?.redacted
    ? (item.draft.notice || '受限来源已撤权，原草稿正文已隐藏')
    : item.draft?.sourceVersionsChanged
      ? '提示：关联原文已更新，建议核对后再保存'
      : item.draft?.updatedAt
        ? `上次保存：${formatLocalTime(item.draft.updatedAt)}`
        : '尚未保存到服务器';

  $('draft-backdrop').hidden = false;
  $('draft-drawer').hidden = false;
  document.querySelectorAll('.source-draft-action').forEach((button) => {
    button.setAttribute('aria-expanded', 'true');
  });
  $('draft-textarea').focus({ preventScroll: true });
}

function closeDraftDrawer({ restoreFocus = true } = {}) {
  if (!state.evidence.draftOpen) return;
  state.evidence.draftOpen = false;
  $('draft-backdrop').hidden = true;
  $('draft-drawer').hidden = true;
  document.querySelectorAll('.source-draft-action').forEach((button) => {
    button.setAttribute('aria-expanded', 'false');
  });
  if (restoreFocus) {
    state.evidence.draftTriggerEl?.focus({ preventScroll: true });
  }
}

async function copyDraftText() {
  const text = $('draft-textarea').value.trim();
  if (!text) {
    $('draft-status-text').textContent = '草稿内容为空';
    return;
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = $('draft-textarea');
      ta.select();
      const ok = document.execCommand('copy');
      if (!ok) throw new Error('copy_failed');
    }
    $('draft-copy-label').textContent = '已复制';
    $('draft-status-text').textContent = '已复制到剪贴板';
    setTimeout(() => {
      if ($('draft-copy-label')) $('draft-copy-label').textContent = '复制';
    }, 1800);
  } catch {
    showToast('复制失败，请手动选中草稿文本复制（已保留您的编辑）', { error: true });
  }
}

async function saveDraftToServer() {
  const item = state.evidence.item;
  if (!item) return;
  const content = $('draft-textarea').value;
  const btn = $('draft-save-btn');
  btn.disabled = true;
  try {
    const payload = {
      content,
      sourceVersionsKey: item.currentSourceVersionsKey || '',
    };
    if (item.draft?.updatedAt) {
      payload.expectedUpdatedAt = item.draft.updatedAt;
    }
    const res = await apiFetch(`/api/v1/work-items/${encodeURIComponent(item.id)}/draft`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
    item.draft = res.draft;
    state.evidence.draftDirtyByItem.delete(item.id);
    $('draft-sync-hint').textContent = `已保存：${formatLocalTime(res.draft.updatedAt)}`;
    $('draft-status-text').textContent = '草稿已保存到私有实例';
    showToast('草稿已保存');
    loadBrief();
  } catch (err) {
    if (err?.status === 409 || err?.payload?.error === 'draft_conflict') {
      showToast('草稿已被其他会话更新，请刷新核对后再保存（本地编辑已保留）', { error: true });
    } else {
      showToast(`保存草稿失败（本地编辑已保留）: ${err.message}`, { error: true });
    }
  } finally {
    btn.disabled = false;
  }
}

// ── Account workspace: Connections, Identity Suggestions, Notifications ───────
const BRIEF_DELIVERY_LABELS = {
  delivered: '飞书已送达',
  pending: '飞书投递中',
  failed: '飞书发送失败',
  unknown: '飞书投递结果未知',
  blocked: '飞书暂未投递',
  not_attempted: '飞书尚未投递',
};
const BRIEF_DELIVERY_REASONS = {
  notifier_not_configured: '未配置飞书通知',
  recipient_not_approved: '接收人未获批准',
  quiet_hours: '免打扰时段',
  rule_disabled: '规则已停用',
  rule_deleted: '规则已删除',
  rule_changed: '规则已变更，等待重新生成',
  dispatch_failed: '发起投递失败',
};

function briefGenerationLabel(run) {
  if (run.generationStatus === 'failed') return '生成失败';
  return run.generationStatus === 'generated' ? '已生成' : '生成详情未记录';
}

function briefCoverageLabel(coverage) {
  if (!coverage) return '来源覆盖未记录';
  if (coverage.gaps.length > 0) return coverage.gaps.length + ' 个来源有缺口';
  return coverage.sourceCount ? '已检查来源，未发现缺口' : '本次没有可检查的来源';
}

function renderBriefRunEntry() {
  const latest = state.governance.briefRuns[0];
  $('brief-run-link').hidden = (!state.sampleData && state.connectionCount === 0) || !latest;
  if (latest) {
    const pending = state.brief.data?.counts?.pending;
    $('brief-run-title').textContent = Number.isFinite(pending) ? `${pending} 项待处理` : '今日决策简报';
    $('brief-run-label').textContent = [
      latest.dateKey, briefGenerationLabel(latest),
      briefCoverageLabel(latest.coverage), BRIEF_DELIVERY_LABELS[latest.delivery.status],
    ].join(' · ');
  }
}

function renderDailyBriefRuns(body) {
  body.appendChild(el('h3', { class: 'gov-section-title', text: '定时简报记录' }));
  if (state.governance.briefRunsUnavailable) {
    body.appendChild(el('p', { class: 'gov-meta', text: '简报记录读取失败。' }));
  } else if (state.governance.briefRuns.length === 0) {
    body.appendChild(el('p', { class: 'gov-meta', text: '暂无定时简报记录。' }));
  }

  for (const run of state.governance.briefRuns) {
    const reason = BRIEF_DELIVERY_REASONS[run.delivery.reason];
    const connections = state.governance.connections;
    const gaps = run.coverage?.gaps || [];
    body.appendChild(el('div', { class: 'gov-card brief-run-card' },
      el('div', { class: 'gov-card-head' },
        el('h4', { text: run.dateKey + ' · ' + run.ruleId }),
        run.timezone ? el('span', { class: 'gov-meta', text: run.timezone }) : null,
      ),
      el('ol', { class: 'brief-run-steps' },
        el('li', {}, el('strong', { text: '生成' }), el('span', {
          text: briefGenerationLabel(run) + (run.generationStatus !== 'unrecorded'
            ? ' · ' + formatLocalTime(run.recordedAt) : ''),
        })),
        el('li', {}, el('strong', { text: '来源覆盖' }), el('span', { text: briefCoverageLabel(run.coverage) }),
          gaps.length > 0 ? el('ul', { class: 'brief-run-gaps' },
            ...gaps.map((gap) => {
              const connection = connections.find((item) => item.id === gap.connectionId);
              return el('li', { text: [
                connection?.sourceLabel || connection?.displayName || CHANNEL_LABELS[gap.channel] || '来源',
                gap.reason,
                gap.lastSyncedAt ? '上次同步 ' + formatLocalTime(gap.lastSyncedAt) : null,
              ].filter(Boolean).join(' · ') });
            }),
          ) : null,
        ),
        el('li', {}, el('strong', { text: '飞书投递' }), el('span', {
          text: [
            BRIEF_DELIVERY_LABELS[run.delivery.status], reason,
            run.delivery.attempts ? '尝试 ' + run.delivery.attempts + ' 次' : null,
            run.delivery.updatedAt ? formatLocalTime(run.delivery.updatedAt) : null,
          ].filter(Boolean).join(' · '),
        })),
      ),
    ));
  }
}

async function refreshBriefRuns() {
  try {
    const result = await apiFetch('/api/v1/brief-runs?limit=30');
    state.governance.briefRuns = result.runs || [];
    state.governance.briefRunsUnavailable = false;
    renderBriefRunEntry();
  } catch (err) {
    if (err.status === 401) return;
    state.governance.briefRunsUnavailable = true;
  }
}

async function refreshGovernanceData() {
  try {
    const [connRes, sugRes, notifRes] = await Promise.all([
      apiFetch('/api/v1/connections'),
      apiFetch('/api/v1/identity-suggestions'),
      apiFetch('/api/v1/notifications?limit=30'),
      refreshBriefRuns(),
    ]);
    state.governance.connections = connRes.connections || [];
    state.connectionCount = state.governance.connections.length;
    state.governance.suggestions = sugRes.suggestions || [];
    state.governance.notifications = notifRes.notifications || [];

    const syncTimes = state.governance.connections
      .map((c) => c.lastSyncedAt)
      .filter(Boolean)
      .sort();
    state.lastSyncAt = syncTimes.at(-1) || null;

    updateSyncDisplay();
    if (state.activeScreen === 'brief') renderBrief();
    if (state.activeScreen === 'governance') renderGovernanceBody();
  } catch (err) {
    if (err.status === 401) return;
  }
}

function openGovernancePage(tab = 'connections', triggerEl = null, { pushHistory = true } = {}) {
  if (state.activeScreen === 'brief' || state.activeScreen === 'relationships') {
    state.governance.returnTo = state.activeScreen;
  }
  state.governance.tab = tab;
  state.governance.triggerEl = triggerEl || document.activeElement;
  switchScreen('governance', { pushHistory });
  renderGovernanceBody();
  if (tab === 'notifications' || tab === 'connections') void refreshGovernanceData();
  requestAnimationFrame(() => {
    if ($('mail-connection-form-panel').hidden) {
      document.querySelector(`[data-gov-tab="${tab}"]`)?.focus({ preventScroll: true });
    }
  });
}

const MAIL_DRIVERS = {
  msgraph: { label: 'Microsoft 365 / Outlook', scope: '文件夹 ID', example: 'Inbox, SentItems' },
  gmail: { label: 'Gmail / Google Workspace', scope: '标签 ID', example: 'INBOX, SENT' },
  imap: { label: '通用 IMAP', scope: '文件夹路径', example: 'INBOX, Sent' },
};
const MAIL_DRIVER_MARKS = { msgraph: 'M365', gmail: 'G', imap: 'IMAP' };
const MAIL_STATUS = {
  syncing: '同步中', synced: '已同步', pending: '待首次同步', paused: '已暂停',
  revoked: '已撤权', attention: '需检查', credential_missing: '待配置凭证', disabled: '邮件同步未启用',
};
const SCOPE_STATUS = {
  complete: { label: '完整', tone: 'tone-green' },
  partial: { label: '部分', tone: 'tone-gold' },
  gap: { label: '缺口', tone: 'tone-error' },
  pending: { label: '待同步', tone: 'tone-neutral' },
};
const MAIL_ISSUES = {
  revoked: '授权已撤销', credential_invalid: '凭证无效', credential_expired: '凭证已过期',
  not_synced: '该范围尚未同步', scope_failed: '该范围同步失败', scope_partial: '该范围只完成部分同步',
  history_gap: '历史游标失效，回补范围可能有限', messages_unavailable: '部分邮件无法读取',
  unparsed_attachments: '部分附件未解析',
};
const MAIL_FORM_ERRORS = {
  invalid_mail_name: '请填写连接名称。',
  invalid_mail_scopes: '请输入有效的文件夹或标签，最多 20 个。',
  invalid_imap_credentials: '请核对服务器、TLS 端口、邮箱账号和应用密码。',
  invalid_mail_oauth_credentials: '请输入可用的访问令牌，或填写刷新令牌和应用凭证。',
  invalid_msgraph_tenant: '请填写有效的 Microsoft 租户 ID。',
};

function setMailForm(open) {
  const panel = $('mail-connection-form-panel');
  const form = $('mail-connection-form');
  panel.hidden = !open;
  $('governance-body').hidden = open;
  form.reset();
  $('mail-form-error').hidden = true;
  updateMailFormFields();
  if (open) $('mail-driver').focus();
}

function updateMailFormFields() {
  const driver = $('mail-driver').value;
  const config = MAIL_DRIVERS[driver];
  for (const [id, enabled] of [['mail-oauth-fields', driver !== 'imap'], ['mail-imap-fields', driver === 'imap']]) {
    $(id).disabled = !enabled;
    $(id).hidden = !enabled;
  }
  $('mail-tenant-label').hidden = driver !== 'msgraph';
  $('mail-scope-label').textContent = config.scope;
  $('mail-scopes').placeholder = config.example;
  $('mail-scope-hint').textContent = '用逗号分隔，留空时使用默认收件箱。';
}

async function submitMailConnection(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form));
  const { driver, displayName } = data;
  const scopes = String(data.scopes || '').split(/[,，]/u).map((value) => value.trim()).filter(Boolean);
  const credential = driver === 'imap'
    ? { host: data.host, port: data.port, user: data.user, pass: data.pass }
    : { accessToken: data.accessToken, refreshToken: data.refreshToken, clientId: data.clientId,
      clientSecret: data.clientSecret, tenantId: driver === 'msgraph' ? data.tenantId : undefined };
  $('mail-form-error').hidden = true;
  $('mail-form-submit').disabled = true;
  try {
    await apiFetch('/api/v1/mail-connections', {
      method: 'POST', body: JSON.stringify({ driver, displayName, ...(scopes.length ? { scopes } : {}), credential }),
    });
    setMailForm(false);
    showToast('邮箱连接已保存，可以开始同步。');
    await refreshGovernanceData();
  } catch (err) {
    if (err.status === 401) setMailForm(false);
    else {
      $('mail-form-error').textContent = MAIL_FORM_ERRORS[err.payload?.error] || '邮箱连接未能保存，请检查配置后再试。';
      $('mail-form-error').hidden = false;
    }
  } finally {
    $('mail-form-submit').disabled = false;
  }
}

async function syncSource(conn, button) {
  button.disabled = true;
  button.textContent = '同步中…';
  try {
    const result = await apiFetch('/api/v1/connections/' + encodeURIComponent(conn.id) + '/sync', {
      method: 'POST', body: '{}',
    });
    if (result.reason === 'sync_in_progress') showToast('此来源正在同步。');
    else if (result.skipped) showToast('此来源本轮已跳过。');
    else if (!result.ok || result.coverageStatus === 'gap' || result.coverageStatus === 'partial') {
      showToast('同步未完整，请查看来源覆盖详情。', { error: true });
    } else showToast('已同步 ' + (conn.sourceLabel || conn.displayName));
  } catch (err) {
    if (err.status !== 401) showToast('同步未能启动，请稍后重试。', { error: true });
  } finally {
    button.disabled = false;
    button.textContent = conn.mail ? '同步邮箱' : '同步此来源';
    await Promise.all([refreshGovernanceData(), loadBrief(), loadPeople()]);
  }
}

function renderMailConnection(conn) {
  const mail = conn.mail;
  const coverage = COVERAGE_META[mail.coverageStatus] || { tone: 'tone-neutral', label: '待同步' };
  const scopeLabel = mail.scopeKind === 'label' ? '标签' : '文件夹';
  const completeScopes = mail.scopes.filter((scope) => scope.status === 'complete').length;
  const health = (() => {
    if (mail.syncStatus === 'syncing') return { label: '同步中', tone: 'tone-blue' };
    if (['revoked', 'error', 'credential_missing'].includes(mail.syncStatus)) {
      return { label: MAIL_STATUS[mail.syncStatus], tone: 'tone-error' };
    }
    if (mail.syncStatus === 'paused') return { label: '已暂停', tone: 'tone-neutral' };
    if (!mail.lastSuccessAt) return { label: '等待首次同步', tone: 'tone-neutral' };
    if (mail.coverageStatus === 'complete') return { label: '连接正常', tone: 'tone-green' };
    if (['gap', 'partial'].includes(mail.coverageStatus)) return { label: '需检查覆盖', tone: 'tone-gold' };
    return { label: '已同步', tone: coverage.tone };
  })();
  const sourceTimestamp = mail.syncStatus === 'syncing'
    ? '正在读取邮箱范围'
    : mail.lastSuccessAt
      ? `最近成功同步 ${formatLocalTime(mail.lastSuccessAt)}${mail.lastAttemptAt && mail.lastAttemptAt !== mail.lastSuccessAt ? ` · 上次尝试 ${formatLocalTime(mail.lastAttemptAt)}` : ''}`
      : mail.lastAttemptAt
        ? `上次尝试 ${formatLocalTime(mail.lastAttemptAt)} · 尚无成功记录`
        : '尚未同步';

  return el('article', { class: `source-card mail-source${health.tone === 'tone-green' ? '' : ' has-attention'}` },
    el('div', { class: 'source-card-head' },
      el('div', { class: 'source-identity' },
        el('span', { class: 'source-mark', 'aria-hidden': 'true', text: MAIL_DRIVER_MARKS[mail.driver] }),
        el('div', { class: 'source-title' },
          el('h4', { text: conn.sourceLabel || conn.displayName }),
          el('p', { text: MAIL_DRIVERS[mail.driver].label }),
        ),
      ),
      el('span', { class: `status-badge ${health.tone}`, text: health.label }),
    ),
    el('div', { class: 'source-facts' },
      el('span', { text: `${mail.scopes.length} 个${scopeLabel} · ${completeScopes} 完整` }),
      el('span', { text: `已入库 ${conn.sourceCount || 0} 条` }),
    ),
    el('details', { class: 'source-scopes' },
      el('summary', { class: 'source-scopes-head' },
        el('span', {},
          el('strong', { text: `${scopeLabel}覆盖` }),
          el('small', { text: `${completeScopes}/${mail.scopes.length} 完整` }),
        ),
        el('span', { class: 'icon-label' }, el('span', { text: '查看范围' }), svgIcon('i-chevron', 12, 12)),
      ),
      el('ul', { class: 'mail-scope-list', 'aria-label': scopeLabel + '覆盖' }, ...mail.scopes.map((scope) => {
        const meta = SCOPE_STATUS[scope.status] || SCOPE_STATUS.pending;
        const issues = scope.issues.map((issue) => issue === 'unparsed_attachments'
          ? `${scope.unparsedMessages} 封邮件的附件未解析`
          : MAIL_ISSUES[issue]).filter(Boolean);
        return el('li', {},
          el('div', { class: 'scope-line' },
            el('strong', { text: scope.key }),
            el('span', { class: `scope-state ${meta.tone}` }, el('i'), el('span', { text: meta.label })),
          ),
          issues.length ? el('p', { class: 'scope-issue', text: issues.join(' · ') }) : null,
        );
      })),
    ),
    el('div', { class: 'source-card-footer' },
      el('span', { class: 'source-timestamp', text: sourceTimestamp }),
      el('div', { class: 'source-actions' },
        el('button', { type: 'button', class: 'btn-secondary btn-sm', text: '同步邮箱',
        disabled: ['syncing', 'revoked', 'paused', 'credential_missing'].includes(mail.syncStatus),
        onClick: (event) => syncSource(conn, event.currentTarget),
        }),
      ),
    ),
  );
}

async function syncAllSources() {
  if (state.syncStatus === 'syncing') return;
  state.syncStatus = 'syncing';
  updateSyncDisplay();
  try {
    const result = await apiFetch('/api/v1/sync', { method: 'POST', body: '{}' });
    const needsAttention = !result.ok || result.results?.some(row =>
      ['gap', 'partial'].includes(row.coverageStatus));
    if (needsAttention) showToast('部分来源同步未完整，请查看覆盖详情。', { error: true });
    else if (result.skipped) showToast('本轮有来源已跳过或正在同步。');
    else if (result.total) showToast('全部来源已完成同步');
    else showToast('暂无可同步的来源。');
    await Promise.all([refreshGovernanceData(), loadBrief(), loadPeople()]);
  } catch (error) {
    if (error.status !== 401) showToast('同步未完成，请查看来源状态后重试。', { error: true });
  } finally {
    state.syncStatus = 'ready';
    updateSyncDisplay();
  }
}

function renderGovernanceBody() {
  document.querySelectorAll('[data-gov-tab]').forEach((btn) => {
    const active = btn.dataset.govTab === state.governance.tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  const body = $('governance-body');
  clearNode(body);

  if (state.governance.tab === 'connections') {
    const conns = state.governance.connections;
    const mailConnections = conns.filter((conn) => conn.mail);
    const otherConnections = conns.filter((conn) => !conn.mail);
    const statusOf = (conn) => conn.mail?.coverageStatus || conn.coverageStatus;
    const attentionCount = conns.filter((conn) =>
      ['gap', 'partial'].includes(statusOf(conn)) || ['revoked', 'error'].includes(conn.status)).length;
    const healthyCount = conns.length - attentionCount;
    body.appendChild(el('section', { class: 'source-overview' },
      el('div', { class: 'source-overview-copy' },
        el('span', { class: 'source-overview-kicker', text: '当前连接健康' }),
        el('strong', {
          text: conns.length === 0
            ? '尚未接入来源'
            : attentionCount
              ? `${attentionCount} 项需要检查`
              : '已连接的来源均正常',
        }),
        conns.length ? el('p', {
          text: [
            `${healthyCount}/${conns.length} 个来源正常`,
            state.lastSyncAt ? `最近同步 ${formatLocalTime(state.lastSyncAt)}` : '尚未同步',
          ].join(' · '),
        }) : null,
      ),
      el('div', { class: 'source-overview-actions' },
        el('button', {
          type: 'button', class: 'btn-ghost btn-sm icon-label',
          onClick: () => refreshGovernanceData(),
        }, svgIcon('i-refresh', 14, 14), el('span', { text: '刷新状态' })),
        conns.length > 1 ? el('button', {
          type: 'button', id: 'source-sync-all-btn', class: 'btn-secondary btn-sm',
          disabled: state.syncStatus === 'syncing', onClick: syncAllSources,
        }, el('span', { text: state.syncStatus === 'syncing' ? '同步中…' : '同步全部' })) : null,
      ),
    ));
    body.appendChild(el('div', { class: 'source-section-head' },
      el('div', {},
        el('h3', { text: '邮箱' }),
        el('p', { text: '查看每个邮箱的同步范围与待处理缺口' }),
      ),
      el('button', { type: 'button', class: 'btn-primary btn-sm', id: 'mail-add-btn', text: '添加邮箱', onClick: () => setMailForm(true) }),
    ));
    for (const conn of mailConnections) body.appendChild(renderMailConnection(conn));
    if (mailConnections.length === 0) {
      body.appendChild(el('div', { class: 'source-empty' },
        el('strong', { text: '还没有邮箱连接' }),
        el('p', { text: '连接 Microsoft 365、Gmail 或 IMAP 后，邮件会进入待处理简报。' }),
      ));
    }
    if (otherConnections.length) {
      body.appendChild(el('div', { class: 'source-section-head' },
        el('div', {},
          el('h3', { text: '其他来源' }),
          el('p', { text: '群聊、公开信源和企业连接的同步状态' }),
        ),
      ));
    }
    for (const conn of otherConnections) {
      const cov = COVERAGE_META[conn.coverageStatus] || { label: conn.coverageStatus, tone: 'tone-neutral' };
      const isRevoked = conn.status === 'revoked';
      const channelLabel = CHANNEL_LABELS[conn.channel] || conn.channel;
      const scopes = conn.cursors || [];
      const incompleteScopes = scopes.filter((scope) => scope.coverageStatus !== 'complete');
      body.appendChild(
        el('article', { class: `source-card source-card-compact${isRevoked || ['gap', 'partial'].includes(conn.coverageStatus) ? ' has-attention' : ''}` },
          el('div', { class: 'source-card-head' },
            el('div', { class: 'source-identity' },
              el('span', { class: 'source-mark', 'aria-hidden': 'true', text: channelLabel.slice(0, 1) }),
              el('div', { class: 'source-title' },
                el('h4', { text: conn.sourceLabel || conn.displayName }),
                el('p', { text: `${channelLabel} · ${scopes.length} 个同步范围` }),
              ),
            ),
            el('span', {
              class: `status-badge ${isRevoked ? 'tone-error' : cov.tone}`,
              text: isRevoked ? '已撤权' : cov.label,
            }),
          ),
          el('div', { class: 'source-facts' },
            el('span', { text: `已入库 ${conn.sourceCount || 0} 条` }),
            el('span', { text: conn.lastSyncedAt ? `最近同步 ${formatLocalTime(conn.lastSyncedAt)}` : '尚未同步' }),
            el('span', { text: conn.status === 'active' ? '连接正常' : conn.status === 'paused' ? '已暂停' : '需要检查' }),
          ),
          incompleteScopes.length
            ? el('p', { class: 'source-gap-note', text: `需检查：${incompleteScopes.map((scope) => scope.scopeKey).join('、')}` })
            : null,
          el('div', { class: 'source-card-footer' },
            el('span', { class: 'source-timestamp', text: `${channelLabel}连接` }),
            el('div', { class: 'source-actions' },
            el('button', {
              type: 'button',
              class: 'btn-ghost btn-sm',
              text: '检查连接',
              onClick: async () => {
                try {
                  const res = await apiFetch(`/api/v1/connections/${encodeURIComponent(conn.id)}/probe`, {
                    method: 'POST',
                    body: JSON.stringify({}),
                  });
                  showToast(`探测完成 (${conn.sourceLabel || conn.displayName}): ${res.connectionStatus}`);
                } catch (err) {
                  showToast(`探测结果: ${err.message}`, { error: true });
                }
                await refreshGovernanceData();
              },
            }),
            el('button', {
              type: 'button',
              class: 'btn-secondary btn-sm',
              text: '立即同步',
              onClick: (event) => syncSource(conn, event.currentTarget),
            }),
            ),
          ),
        ),
      );
    }
    return;
  }

  if (state.governance.tab === 'identity') {
    body.appendChild(
      el(
        'div',
        { class: 'gov-actions' },
        el('button', {
          type: 'button',
          class: 'btn-secondary btn-sm',
          text: '重新计算身份归并建议',
          onClick: async () => {
            try {
              await apiFetch('/api/v1/identity-suggestions/recompute', { method: 'POST', body: JSON.stringify({}) });
              await refreshGovernanceData();
              showToast('已更新跨渠道身份建议');
            } catch (err) {
              showToast(`重算失败: ${err.message}`, { error: true });
            }
          },
        }),
      ),
    );

    const suggestions = state.governance.suggestions;
    if (suggestions.length === 0) {
      body.appendChild(el('p', { class: 'gov-meta', text: '当前没有待确认的跨渠道身份建议。' }));
      return;
    }

    for (const sug of suggestions) {
      const decide = async (decision) => {
        try {
          await apiFetch(`/api/v1/identity-suggestions/${encodeURIComponent(sug.identity_id)}/decision`, {
            method: 'POST',
            body: JSON.stringify({ personId: sug.person_id, decision }),
          });
          showToast(
            decision === 'same' ? '已确认为同一人并归并' : decision === 'different' ? '已标记为不同人' : '已跳过该建议',
          );
          if (decision === 'skip') {
            state.governance.suggestions = state.governance.suggestions.filter(
              (s) => !(s.identity_id === sug.identity_id && s.person_id === sug.person_id),
            );
            updateSyncDisplay();
            renderGovernanceBody();
          } else {
            await Promise.all([refreshGovernanceData(), loadBrief(), loadPeople()]);
          }
        } catch (err) {
          showToast(`身份确认操作失败: ${err.message}`, { error: true });
        }
      };

      body.appendChild(
        el(
          'div',
          { class: 'gov-card' },
          el(
            'div',
            { class: 'gov-card-head' },
            el('h3', { text: `${sug.identity_name || sug.native_id} ↔ ${sug.person_name}` }),
            el('span', { class: 'status-badge tone-blue', text: `评分 ${sug.score ?? '-'}` }),
          ),
          el('div', {
            class: 'gov-meta',
            text: `渠道: ${CHANNEL_LABELS[sug.channel] || sug.channel} (${sug.native_id})`,
          }),
          (sug.recallReasons || []).length > 0
            ? el('div', { class: 'gov-meta', text: `依据: ${sug.recallReasons.join('；')}` })
            : null,
          el(
            'div',
            { class: 'gov-actions' },
            el('button', { type: 'button', class: 'btn-primary btn-sm', text: '确认同一人', onClick: () => decide('same') }),
            el('button', { type: 'button', class: 'btn-secondary btn-sm', text: '不是同一人', onClick: () => decide('different') }),
            el('button', { type: 'button', class: 'btn-ghost btn-sm', text: '跳过', onClick: () => decide('skip') }),
          ),
        ),
      );
    }
    return;
  }

  // Daily briefs and individual reminders
  renderDailyBriefRuns(body);
  body.appendChild(el('h3', { class: 'gov-section-title', text: '个人提醒' }));
  const displayedRuns = new Set(state.governance.briefRuns.map((run) => run.id));
  const notifications = state.governance.notifications;
  const digestDeliveries = notifications.filter((row) => displayedRuns.has(row.idempotencyKey));
  const reminderDeliveries = notifications.filter((row) => !displayedRuns.has(row.idempotencyKey));
  if (reminderDeliveries.length === 0) {
    body.appendChild(el('p', { class: 'gov-meta', text: '暂无个人提醒投递记录。' }));
  }
  const digestDetails = digestDeliveries.length > 0
    ? el('details', { class: 'brief-delivery-details' }, el('summary', { text: '简报投递明细' }))
    : null;
  if (digestDetails) body.appendChild(digestDetails);
  const statusMap = {
    delivered: { label: '已送达', tone: 'tone-green' },
    unknown: { label: '结果未知', tone: 'tone-gold' },
    failed: { label: '发送失败', tone: 'tone-error' },
    pending: { label: '投递中', tone: 'tone-neutral' },
  };
  for (const n of [...reminderDeliveries, ...digestDeliveries]) {
    const meta = statusMap[n.status] || { label: n.status, tone: 'tone-neutral' };
    const target = displayedRuns.has(n.idempotencyKey) ? digestDetails : body;
    target.appendChild(
      el(
        'div',
        { class: 'gov-card' },
        el(
          'div',
          { class: 'gov-card-head' },
          el('h3', { text: n.title }),
          el('span', { class: `status-badge ${meta.tone}`, text: meta.label }),
        ),
        el('div', { class: 'gov-meta', text: n.bodyPreview || '（仅标题提醒）' }),
        el('div', {
          class: 'gov-meta tabular-nums',
          text: `接收人: ${n.recipientOpenId} · 尝试次数: ${n.attempts} · uuid: ${n.platformUuid.slice(0, 10)}… · ${formatLocalTime(n.updatedAt)}`,
        }),
        n.lastError ? el('div', { class: 'gov-meta', style: 'color: var(--error);', text: `原因: ${n.lastError}` }) : null,
        n.status === 'unknown' || n.status === 'failed'
          ? el(
              'div',
              { class: 'gov-actions' },
              el('button', {
                type: 'button',
                class: 'btn-secondary btn-sm',
                text: '去重窗内重试',
                onClick: async () => {
                  try {
                    const res = await apiFetch('/api/v1/notifications/send', {
                      method: 'POST',
                      body: JSON.stringify({
                        idempotencyKey: n.idempotencyKey,
                        recipientOpenId: n.recipientOpenId,
                        workItemId: n.workItemId,
                        ruleKey: n.ruleKey,
                        title: n.title,
                        bodyPreview: n.bodyPreview,
                      }),
                    });
                    showToast(`重试结果: ${res.status}`);
                  } catch (err) {
                    showToast(`重试失败: ${err.message}`, { error: true });
                  }
                  await refreshGovernanceData();
                },
              }),
            )
          : null,
      ),
    );
  }
}

// ── Calendar Modal ────────────────────────────────────────────────────────────
let calendarTrigger = null;
function openCalendarModal(workItem, person) {
  calendarTrigger = document.activeElement;
  const cand = workItem?.candidate || {};
  $('calendar-title-input').value = `跟进 ${person?.display_name || ''} · ${workItem?.title || '重要事项'}`.trim();
  const nextHour = new Date(Date.now() + 3600_000);
  nextHour.setMinutes(0, 0, 0);
  const localIso = new Date(nextHour.getTime() - nextHour.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);
  $('calendar-datetime-input').value = localIso;
  $('calendar-tz-input').value = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  if (cand.suggestedFollowupTime) {
    $('calendar-title-input').placeholder = cand.suggestedFollowupTime;
  }
  $('calendar-backdrop').hidden = false;
  $('calendar-modal').hidden = false;
  $('calendar-title-input').focus();
}

function closeCalendarModal() {
  $('calendar-backdrop').hidden = true;
  $('calendar-modal').hidden = true;
  calendarTrigger?.focus?.();
}

// ── Screen Switching ──────────────────────────────────────────────────────────
function switchScreen(screen, { pushHistory = true } = {}) {
  if (state.activeScreen === 'brief' && screen !== 'brief') {
    state.brief.scrollTop = $('brief-list').scrollTop || window.scrollY || 0;
  }
  state.activeScreen = screen;
  updateNavigationChrome();
  if (pushHistory) updateBrowserUrl(false);
}

// ── Bootstrap & Event Listeners ───────────────────────────────────────────────
async function loadAuthenticatedWorkspace(initialBriefData = null) {
  hideAuthGate();
  const canReuseBrief =
    Boolean(initialBriefData) &&
    state.brief.status === 'pending' &&
    !state.brief.q &&
    state.brief.groupBy === 'person';
  await Promise.all([
    refreshGovernanceData(),
    loadBrief({ preloadedData: canReuseBrief ? initialBriefData : null }),
    loadPeople(),
  ]);

  if (state.pendingDeepWorkItemId) {
    const wiId = state.pendingDeepWorkItemId;
    state.pendingDeepWorkItemId = null;
    await openWorkItemEvidence(wiId, 'brief', { pushHistory: false });
  } else {
    const params = new URLSearchParams(window.location.search);
    const viewParam = params.get('view');
    if (viewParam === 'contact' && params.get('person')) {
      await openContactRecord(params.get('person'), { pushHistory: false });
    } else if (viewParam === 'relationships') {
      switchScreen('relationships', { pushHistory: false });
    } else if (viewParam === 'sources') {
      openGovernancePage('connections', null, { pushHistory: false });
    } else {
      switchScreen('brief', { pushHistory: false });
    }
  }
}

async function initApp() {
  const params = new URLSearchParams(window.location.search);
  const deepWorkItem = params.get('workItem');
  if (deepWorkItem) state.pendingDeepWorkItemId = deepWorkItem;

  $('menu-auth-action').title = state.deviceName;

  try {
    const health = await fetch('/api/v1/health').then((r) => r.json());
    state.requireAuth = Boolean(health?.requireAuth);
    state.workspaceMode = health?.workspaceMode === 'demo' ? 'demo' : 'workspace';
    state.sampleData = Boolean(health?.sampleData);
    state.connectionCount = Number(health?.counts?.connections || 0);
    $('sample-mode-option').hidden = state.sampleData;
  } catch {
    state.requireAuth = false;
  }

  if (state.requireAuth && !state.token) {
    showAuthGate();
    return;
  }

  try {
    const initialBrief = await apiFetch(
      `/api/v1/brief?groupBy=${encodeURIComponent(state.brief.groupBy)}&status=${encodeURIComponent(state.brief.status)}&q=${encodeURIComponent(state.brief.q)}`,
    );
    state.authenticated = true;
    await loadAuthenticatedWorkspace(initialBrief);
  } catch (err) {
    if (err.status === 401) {
      return;
    }
    await loadAuthenticatedWorkspace();
  }
}

function bindEvents() {
  // Primary nav
  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.nav;
      switchScreen(target);
      if (target === 'brief') loadBrief();
      if (target === 'relationships') loadPeople();
    });
  });

  $('brand-home-link').addEventListener('click', (e) => {
    e.preventDefault();
    switchScreen('brief');
    loadBrief();
  });

  $('evidence-back-btn').addEventListener('click', () => {
    if (state.activeScreen === 'contact-record') {
      switchScreen('relationships');
      state.relationships.mobileDetailOpen = Boolean(state.relationships.selectedPersonId);
      $('contact-layout').classList.toggle('is-detail-open', state.relationships.mobileDetailOpen);
      void loadPeople({ preserveSelected: true }).then(() => $('contact-record-open')?.focus({ preventScroll: true }));
      return;
    }
    if (state.activeScreen === 'governance') {
      const returnTo = state.governance.returnTo;
      switchScreen(returnTo);
      if (returnTo === 'brief') loadBrief();
      else loadPeople({ preserveSelected: true });
      return;
    }
    const returnTo = state.evidenceReturnTo;
    const prevId = state.evidence.workItemId;
    switchScreen(returnTo);
    if (returnTo === 'brief') {
      loadBrief({ restoreFocusId: prevId });
    } else {
      loadPeople({ preserveSelected: true });
    }
  });

  // Brief Group & Status
  document.querySelectorAll('.brief-group-switch button').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.brief.groupBy = btn.dataset.group;
      loadBrief();
    });
  });

  document.querySelectorAll('.brief-status-tabs button').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.brief.status = btn.dataset.status;
      loadBrief();
    });
  });

  // Search with IME protection
  const searchInput = $('brief-search-input');
  const searchClear = $('brief-search-clear');
  searchInput.addEventListener('compositionstart', () => {
    state.isComposingSearch = true;
  });
  searchInput.addEventListener('compositionend', () => {
    state.isComposingSearch = false;
  });
  searchInput.addEventListener('input', () => {
    searchClear.hidden = !searchInput.value;
  });
  searchClear.addEventListener('click', () => {
    searchInput.value = '';
    searchClear.hidden = true;
    state.brief.q = '';
    loadBrief();
    searchInput.focus();
  });
  $('brief-search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (state.isComposingSearch) return;
    state.brief.q = searchInput.value.trim();
    loadBrief();
  });
  $('brief-retry-btn').addEventListener('click', () => loadBrief());
  $('brief-run-link').addEventListener('click', (event) => openGovernancePage('notifications', event.currentTarget));
  const openFirstConnection = () => {
    openGovernancePage('connections', $('onboarding-connect-btn'));
    setMailForm(true);
  };
  $('onboarding-connect-btn').addEventListener('click', openFirstConnection);

  // Mobile contact step back
  $('contact-mobile-back').addEventListener('click', () => {
    state.relationships.mobileDetailOpen = false;
    $('contact-layout').classList.remove('is-detail-open');
  });

  // Evidence mobile segmented tabs
  document.querySelectorAll('[data-evidence-pane]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.evidence.activePane = btn.dataset.evidencePane;
      renderEvidenceView();
    });
  });

  // Account menu
  const accountBtn = $('account-trigger');
  const mobileAccountBtn = $('mobile-auth-btn');
  const accountMenu = $('account-menu-panel');
  let accountMenuTrigger = accountBtn;
  const closeAccountMenu = ({ restoreFocus = false } = {}) => {
    accountMenu.hidden = true;
    accountBtn.setAttribute('aria-expanded', 'false');
    mobileAccountBtn.setAttribute('aria-expanded', 'false');
    if (restoreFocus) accountMenuTrigger?.focus({ preventScroll: true });
  };
  const toggleAccountMenu = (trigger) => {
    const nextOpen = accountMenu.hidden;
    if (nextOpen) {
      accountMenuTrigger = trigger;
      if (trigger === mobileAccountBtn) {
        accountMenu.style.setProperty('--settings-top', `${Math.round(trigger.getBoundingClientRect().bottom) + 8}px`);
      }
    }
    accountMenu.hidden = !nextOpen;
    accountBtn.setAttribute('aria-expanded', String(nextOpen && accountMenuTrigger === accountBtn));
    mobileAccountBtn.setAttribute('aria-expanded', String(nextOpen && accountMenuTrigger === mobileAccountBtn));
    if (nextOpen) $('account-menu-close').focus({ preventScroll: true });
  };
  accountBtn.addEventListener('click', () => toggleAccountMenu(accountBtn));
  $('account-menu-close').addEventListener('click', () => {
    closeAccountMenu({ restoreFocus: true });
  });
  document.querySelectorAll('[data-governance-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeAccountMenu();
      openGovernancePage(btn.dataset.governanceTab, accountMenuTrigger);
    });
  });
  $('menu-auth-action').addEventListener('click', () => {
    closeAccountMenu();
    showAuthGate();
  });
  mobileAccountBtn.addEventListener('click', () => toggleAccountMenu(mobileAccountBtn));

  // Account workspace events
  $('mail-driver').addEventListener('change', () => {
    $('mail-connection-form').querySelectorAll('[data-mail-secret]').forEach((field) => { field.value = ''; });
    updateMailFormFields();
  });
  $('mail-connection-form').addEventListener('submit', submitMailConnection);
  $('mail-form-cancel').addEventListener('click', () => {
    setMailForm(false);
    $('mail-add-btn')?.focus();
  });
  document.querySelectorAll('[data-gov-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.govTab !== 'connections') setMailForm(false);
      state.governance.tab = btn.dataset.govTab;
      renderGovernanceBody();
      if (state.governance.tab === 'notifications') void refreshGovernanceData();
    });
  });

  // Draft drawer events
  $('draft-close-btn').addEventListener('click', () => closeDraftDrawer({ restoreFocus: true }));
  $('draft-backdrop').addEventListener('click', () => closeDraftDrawer({ restoreFocus: true }));
  $('draft-textarea').addEventListener('input', (e) => {
    const wiId = state.evidence.item?.id;
    if (wiId) {
      state.evidence.draftDirtyByItem.set(wiId, e.target.value);
      state.evidence.draftEditCounterByItem.set(wiId, (state.evidence.draftEditCounterByItem.get(wiId) || 0) + 1);
    }
    $('draft-copy-label').textContent = '复制';
  });
  $('draft-generate-btn').addEventListener('click', async () => {
    const item = state.evidence.item;
    if (!item) return;
    const ta = $('draft-textarea');
    if (ta.value.trim() && !window.confirm('当前草稿已有编辑内容，确认用新生成的建议替换吗？')) {
      return;
    }
    const targetItemId = item.id;
    const startEditCount = state.evidence.draftEditCounterByItem.get(targetItemId) || 0;
    const btn = $('draft-generate-btn');
    btn.disabled = true;
    $('draft-status-text').textContent = '正在基于授权原文生成建议草稿…';
    try {
      const res = await apiFetch(`/api/v1/work-items/${encodeURIComponent(targetItemId)}/draft/generate`, {
        method: 'POST',
        body: JSON.stringify({ persist: false }),
      });
      const stillSameItem = state.evidence.item?.id === targetItemId;
      const unchangedEdits = (state.evidence.draftEditCounterByItem.get(targetItemId) || 0) === startEditCount;
      if (!stillSameItem || !unchangedEdits) {
        if (stillSameItem) {
          $('draft-status-text').textContent = '检测到您在生成期间继续编辑，已保留您的当前内容';
        }
        return;
      }
      const generated = res?.generatedDraft?.content || buildSuggestedDraft(item);
      ta.value = generated;
      state.evidence.draftDirtyByItem.set(targetItemId, generated);
      $('draft-status-text').textContent = '已生成建议草稿（未保存 · 请核对后在原渠道发送）';
    } catch (err) {
      const stillSameItem = state.evidence.item?.id === targetItemId;
      const unchangedEdits = (state.evidence.draftEditCounterByItem.get(targetItemId) || 0) === startEditCount;
      if (!stillSameItem) return;
      const code = err?.payload?.error || err?.message || '';
      if (code === 'no_authorized_evidence' || code === 'source_authorization_changed' || err?.status === 403) {
        $('draft-status-text').textContent = '无可用授权原文，已拒绝生成草稿（原有内容已保留）';
        showToast('无可用授权原文，未覆盖现有草稿', { error: true });
      } else if (unchangedEdits) {
        const generated = buildSuggestedDraft(item);
        ta.value = generated;
        state.evidence.draftDirtyByItem.set(targetItemId, generated);
        $('draft-status-text').textContent = '已用本地建议生成草稿（未保存）';
      }
    } finally {
      btn.disabled = false;
    }
  });
  $('draft-copy-btn').addEventListener('click', copyDraftText);
  $('draft-save-btn').addEventListener('click', saveDraftToServer);

  // Auth Gate tabs & forms
  $('auth-tab-pairing').addEventListener('click', () => {
    $('auth-tab-pairing').classList.add('active');
    $('auth-tab-pairing').setAttribute('aria-selected', 'true');
    $('auth-tab-token').classList.remove('active');
    $('auth-tab-token').setAttribute('aria-selected', 'false');
    $('pairing-exchange-form').hidden = false;
    $('session-token-form').hidden = true;
  });
  $('auth-tab-token').addEventListener('click', () => {
    $('auth-tab-token').classList.add('active');
    $('auth-tab-token').setAttribute('aria-selected', 'true');
    $('auth-tab-pairing').classList.remove('active');
    $('auth-tab-pairing').setAttribute('aria-selected', 'false');
    $('session-token-form').hidden = false;
    $('pairing-exchange-form').hidden = true;
  });

  $('pairing-exchange-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = $('pairing-code-input').value.trim();
    const deviceName = $('pairing-device-input').value.trim() || 'BriefDesk Web Console';
    try {
      const res = await apiFetch('/api/v1/pairing/exchange', {
        method: 'POST',
        body: JSON.stringify({ code, deviceName, platform: 'web' }),
      });
      setSessionToken(res.token, res.session?.deviceName || deviceName);
      state.authenticated = true;
      showToast('设备会话配对成功');
      await loadAuthenticatedWorkspace();
    } catch (err) {
      $('auth-error-msg').textContent = `配对失败：${err.message}`;
      $('auth-error-msg').hidden = false;
    }
  });

  $('session-token-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const token = $('session-token-input').value.trim();
    setSessionToken(token, state.deviceName || '已授权 Web 会话');
    try {
      await apiFetch('/api/v1/brief?status=pending');
      state.authenticated = true;
      showToast('设备会话验证通过');
      await loadAuthenticatedWorkspace();
    } catch (err) {
      setSessionToken('', state.deviceName);
      $('auth-error-msg').textContent = `Token 无效或已撤销：${err.message}`;
      $('auth-error-msg').hidden = false;
    }
  });

  // Calendar modal
  $('calendar-close-btn').addEventListener('click', closeCalendarModal);
  $('calendar-cancel-btn').addEventListener('click', closeCalendarModal);
  $('calendar-backdrop').addEventListener('click', closeCalendarModal);
  $('calendar-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const title = $('calendar-title-input').value.trim();
    const dtVal = $('calendar-datetime-input').value;
    const tz = $('calendar-tz-input').value.trim();
    const start = new Date(dtVal);
    const pad = (n) => String(n).padStart(2, '0');
    const toIcsUtc = (d) =>
      `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00Z`;
    const end = new Date(start.getTime() + 30 * 60_000);
    const escapeIcsText = (value) =>
      String(value || '')
        .replace(/\\/g, '\\\\')
        .replace(/\r\n|\r|\n/g, '\\n')
        .replace(/;/g, '\\;')
        .replace(/,/g, '\\,');
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//BriefDesk//Followup//CN',
      'BEGIN:VEVENT',
      `DTSTART:${toIcsUtc(start)}`,
      `DTEND:${toIcsUtc(end)}`,
      `SUMMARY:${escapeIcsText(title)}`,
      `DESCRIPTION:${escapeIcsText(`时区参考 ${tz}`)}`,
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'briefdesk-followup.ics';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    closeCalendarModal();
    showToast(`已生成日程「${title}」`);
  });

  // Global keyboard Escape & outside click
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('calendar-modal').hidden) {
      closeCalendarModal();
    } else if (state.evidence.draftOpen) {
      closeDraftDrawer({ restoreFocus: true });
    } else if (!accountMenu.hidden) {
      closeAccountMenu({ restoreFocus: true });
    }
  });

  document.addEventListener('pointerdown', (e) => {
    if (
      !accountMenu.hidden &&
      !accountMenu.contains(e.target) &&
      !accountBtn.contains(e.target) &&
      !mobileAccountBtn.contains(e.target)
    ) {
      closeAccountMenu();
    }
  });

  // Browser back/forward navigation
  window.addEventListener('popstate', () => {
    const params = new URLSearchParams(window.location.search);
    const workItem = params.get('workItem');
    const view = params.get('view');
    if (workItem) {
      openWorkItemEvidence(workItem, state.evidenceReturnTo, { pushHistory: false });
    } else if (view === 'contact' && params.get('person')) {
      void openContactRecord(params.get('person'), { pushHistory: false });
    } else if (view === 'relationships') {
      if (state.activeScreen === 'contact-record') {
        state.relationships.mobileDetailOpen = Boolean(state.relationships.selectedPersonId);
        $('contact-layout').classList.toggle('is-detail-open', state.relationships.mobileDetailOpen);
      }
      switchScreen('relationships', { pushHistory: false });
      loadPeople();
    } else if (view === 'sources') {
      openGovernancePage('connections', null, { pushHistory: false });
    } else {
      switchScreen('brief', { pushHistory: false });
      loadBrief();
    }
  });
}

bindEvents();
initApp();
