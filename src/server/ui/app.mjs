const TOKEN_STORAGE_KEY = 'briefdesk_session_token';
const DEVICE_STORAGE_KEY = 'briefdesk_device_name';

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
  { action: 'proceed', label: '推进', cls: 'btn-primary btn-sm' },
  { action: 'verify', label: '先核实', cls: 'btn-secondary btn-sm' },
  { action: 'defer', label: '延后', cls: 'btn-secondary btn-sm' },
  { action: 'close', label: '完成', cls: 'btn-secondary btn-sm' },
  { action: 'mute', label: '静音', cls: 'btn-ghost btn-sm' },
];

const state = {
  requireAuth: false,
  token: localStorage.getItem(TOKEN_STORAGE_KEY) || '',
  deviceName: localStorage.getItem(DEVICE_STORAGE_KEY) || '私有实例',
  authenticated: false,
  pendingDeepWorkItemId: null,

  activeScreen: 'brief', // brief | relationships | evidence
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
    selectedDetail: null,
    mobileDetailOpen: false,
    loading: false,
  },

  evidence: {
    workItemId: null,
    item: null,
    activeCitationIdx: 0,
    activePane: 'summary', // summary | sources
    loading: false,
    draftOpen: false,
    draftDirtyByItem: new Map(),
    draftEditCounterByItem: new Map(),
    draftTriggerEl: null,
  },

  governance: {
    open: false,
    tab: 'connections', // connections | identity | notifications
    connections: [],
    suggestions: [],
    notifications: [],
    triggerEl: null,
  },

  lastSyncAt: null,
  syncStatus: 'ready', // ready | syncing | error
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
  $('auth-gate').hidden = false;
  $('screen-brief').hidden = true;
  $('screen-relationships').hidden = true;
  $('screen-evidence').hidden = true;
  $('evidence-back-btn').hidden = true;
  $('topbar-title').textContent = '实例鉴权';
  $('menu-auth-state').textContent = '未鉴权';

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
  $('menu-auth-state').textContent = state.requireAuth ? '已通过设备会话鉴权' : '本地开放实例';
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
  $('account-device-label').textContent = state.deviceName;
  $('menu-device-name').textContent = state.deviceName;
}

// ── Navigation & Sync Chrome ──────────────────────────────────────────────────
function updateNavigationChrome() {
  const screen = state.activeScreen;
  const highlightTarget = screen === 'evidence' ? state.evidenceReturnTo : screen;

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
  } else {
    navRel.setAttribute('aria-current', 'page');
    mobRel.setAttribute('aria-current', 'page');
    navBrief.removeAttribute('aria-current');
    mobBrief.removeAttribute('aria-current');
  }

  $('screen-brief').hidden = screen !== 'brief';
  $('screen-relationships').hidden = screen !== 'relationships';
  $('screen-evidence').hidden = screen !== 'evidence';
  $('brief-search-form').hidden = screen !== 'brief';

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
  } else {
    backBtn.hidden = false;
    $('evidence-back-label').textContent =
      state.evidenceReturnTo === 'relationships' ? '返回客户跟进' : '返回我的简报';
    topbarIcon.className = 'topbar-icon evidence-icon';
    clearNode(topbarIcon);
    topbarIcon.appendChild(svgIcon('i-evidence', 18, 18));
    topbarTitle.textContent = state.evidence.item?.title || '判断依据';
  }
}

function updateSyncDisplay() {
  const syncLabel = state.lastSyncAt ? formatLocalTime(state.lastSyncAt) : '尚未同步';
  $('topbar-sync-label').textContent = state.syncStatus === 'syncing' ? '正在同步...' : `最近同步: ${syncLabel}`;
  $('statusbar-sync').textContent = `最近同步: ${syncLabel}`;
  $('menu-sync-text').textContent = `最近同步: ${syncLabel}`;
  $('sidebar-sync-text').textContent = state.syncStatus === 'syncing' ? '同步中' : state.lastSyncAt ? '已同步' : '已连接';

  const conns = state.governance.connections || [];
  const hasRevoked = conns.some((c) => c.status === 'revoked' || c.status === 'error');
  const hasGap = conns.some((c) => c.coverageStatus === 'gap' || c.coverageStatus === 'partial');
  const syncDot = $('sync-dot');
  const menuDot = $('menu-sync-dot');
  syncDot.className = hasRevoked ? 'is-err' : hasGap ? 'is-warn' : '';
  menuDot.className = syncDot.className;

  const completeCount = conns.filter((c) => c.coverageStatus === 'complete').length;
  const gapCount = conns.filter((c) => c.coverageStatus === 'gap' || c.coverageStatus === 'partial' || c.status === 'revoked').length;
  $('statusbar-coverage').textContent =
    conns.length === 0
      ? '来源覆盖: 暂未接入来源'
      : `来源覆盖: ${completeCount}/${conns.length} 完整${gapCount > 0 ? ` (${gapCount} 项存在缺口/撤权)` : ''}`;

  const sugCount = (state.governance.suggestions || []).length;
  const alertCount = sugCount + gapCount;
  const navBadge = $('nav-governance-badge');
  const pillBadge = $('topbar-governance-count');
  navBadge.textContent = String(alertCount);
  navBadge.hidden = alertCount === 0;
  pillBadge.textContent = String(alertCount);
  pillBadge.hidden = alertCount === 0;

  $('gov-tab-conn-count').textContent = String(conns.length);
  $('gov-tab-id-count').textContent = String(sugCount);
  $('gov-tab-notif-count').textContent = String((state.governance.notifications || []).length);
}

function updateBrowserUrl(replace = false) {
  const url = new URL(window.location.href);
  if (state.activeScreen === 'evidence' && state.evidence.workItemId) {
    url.searchParams.set('workItem', state.evidence.workItemId);
    url.searchParams.delete('view');
  } else {
    url.searchParams.delete('workItem');
    if (state.activeScreen === 'relationships') {
      url.searchParams.set('view', 'relationships');
    } else {
      url.searchParams.delete('view');
    }
  }
  if (replace) window.history.replaceState({}, '', url);
  else window.history.pushState({}, '', url);
}

// ── Screen 1: Brief View ──────────────────────────────────────────────────────
async function loadBrief({ restoreFocusId = null } = {}) {
  state.brief.loading = true;
  state.brief.error = null;
  $('brief-error-banner').hidden = true;
  try {
    const params = new URLSearchParams({
      groupBy: state.brief.groupBy,
      status: state.brief.status,
      q: state.brief.q,
    });
    const res = await apiFetch(`/api/v1/brief?${params.toString()}`);
    state.brief.data = res;
    renderBrief({ restoreFocusId });
  } catch (err) {
    if (err.status === 401) return;
    state.brief.error = err.message || '加载简报失败';
    $('brief-error-text').textContent = `加载简报失败：${state.brief.error}`;
    $('brief-error-banner').hidden = false;
  } finally {
    state.brief.loading = false;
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

  const openBtn = el(
    'button',
    {
      type: 'button',
      class: 'item-open-btn icon-label',
      dataset: { workItemId: item.id },
      onClick: () => openWorkItemEvidence(item.id, 'brief'),
    },
    el('span', { text: done ? '查看判断依据' : '查看详情' }),
    svgIcon('i-chevron', 12, 12),
  );

  return el(
    'article',
    {
      class: `brief-item${done ? ' done-item' : ''}`,
      dataset: { workItemId: item.id },
    },
    el(
      'div',
      { class: 'item-heading' },
      el(
        'div',
        { class: 'item-identity' },
        el('span', { class: 'avatar', 'aria-hidden': 'true', text: initialsOf(primaryHeading) }),
        el(
          'div',
          { class: 'item-identity-text' },
          el('span', { class: 'contact-name', text: primaryHeading }),
          subMeta ? el('span', { class: 'item-company', text: subMeta }) : null,
        ),
      ),
      el(
        'span',
        { class: `status-badge ${statusMeta.tone}` },
        item.status === 'published' ? svgIcon('i-priority', 12, 12) : null,
        el('span', { text: `${statusMeta.label}${scheduleLabel !== statusMeta.label ? ` · ${scheduleLabel}` : ''}` }),
      ),
    ),
    el(
      'div',
      {},
      el('h3', { class: 'item-action', text: item.title }),
      item.summary ? el('p', { class: 'item-summary', text: item.summary }) : null,
      candidate.nextStep
        ? el('p', { class: 'item-next' }, el('b', { text: '下一步' }), candidate.nextStep)
        : null,
    ),
    relations.length > 0
      ? el(
          'div',
          { class: 'item-relations' },
          relations.map((rel) =>
            el(
              'button',
              {
                type: 'button',
                class: 'relation-tag',
                dataset: { relation: rel.type },
                title: `按${rel.label}分组查看`,
                onClick: () => {
                  state.brief.groupBy = rel.filterGroup;
                  syncBriefControlsUi();
                  loadBrief();
                },
              },
              el('small', { text: `${rel.label}:` }),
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
        el('span', { text: channelText }),
        item.hasDraft ? el('span', { class: 'status-badge tone-gold', text: '已有草稿' }) : null,
      ),
      openBtn,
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

function renderBrief({ restoreFocusId = null } = {}) {
  syncBriefControlsUi();
  const counts = state.brief.data.counts || {};
  const pendingCount = counts.pending ?? 0;
  const completedCount = counts.completed ?? 0;
  $('count-pending').textContent = String(pendingCount);
  $('count-completed').textContent = String(completedCount);
  $('nav-brief-count').textContent = String(pendingCount);

  const list = $('brief-list');
  clearNode(list);

  const items = state.brief.data.items || [];
  const groups = state.brief.data.groups || null;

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
            : '连接邮件、飞书群聊或企业微信来源并完成同步后，小简会在这里整理今日重点。',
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
            onClick: () => openGovernanceDrawer('connections', $('topbar-governance-btn')),
          }),
        ),
      ),
    );
    return;
  }

  if (groups && groups.length > 0) {
    for (const grp of groups) {
      const section = el(
        'div',
        { class: 'brief-group-section' },
        el(
          'div',
          { class: 'brief-group-heading' },
          el('span', { text: grp.label }),
          el('span', { class: 'tabular-nums', text: `${grp.count} 项` }),
        ),
        grp.items.map(renderBriefCard),
      );
      list.appendChild(section);
    }
  } else {
    for (const item of items) {
      list.appendChild(renderBriefCard(item));
    }
  }

  if (state.brief.scrollTop > 0) {
    list.scrollTop = state.brief.scrollTop;
    window.scrollTo({ top: state.brief.scrollTop, behavior: 'instant' });
  }
  if (restoreFocusId) {
    const targetBtn = list.querySelector(`.item-open-btn[data-work-item-id="${CSS.escape(restoreFocusId)}"]`);
    targetBtn?.focus({ preventScroll: true });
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

  for (const person of people) {
    const isActive = person.id === state.relationships.selectedPersonId;
    const channelsText = (person.channels || []).map((c) => CHANNEL_LABELS[c] || c).join(' · ');
    const subText = person.openWorkItemCount > 0
      ? `${person.openWorkItemCount} 项待跟进 · ${channelsText || '已归档'}`
      : `${person.messageCount || 0} 条记录 · ${channelsText || '已归档'}`;

    container.appendChild(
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
            renderContactList();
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
}

async function loadPersonDetail(personId) {
  try {
    const res = await apiFetch(`/api/v1/people/${encodeURIComponent(personId)}`);
    state.relationships.selectedDetail = res;
    renderPersonDetail(res);
  } catch (err) {
    if (err.status === 401) return;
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

  const emailIdent = (person.identities || []).find((i) => i.channel === 'email');
  const channelsBadge = (person.identities || []).map((i) => `${CHANNEL_LABELS[i.channel] || i.channel}: ${i.native_id}`).join(' · ');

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
            channelsBadge ? el('span', { text: channelsBadge }) : null,
          ),
        ),
      ),
      el('span', {
        class: `status-badge ${workItems.some((w) => w.status === 'published' || w.status === 'pending_verification') ? 'tone-priority' : 'tone-neutral'}`,
        text: workItems.length > 0 ? `${workItems.length} 条关联事项` : '无待办事项',
      }),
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
              el('b', { text: entry.subject || `${entry.sourceName} · ${chLabel}` }),
              el('time', {
                datetime: entry.occurredAt,
                title: entry.occurredAt,
                text: formatLocalTime(entry.occurredAt),
              }),
            ),
            restricted || missing
              ? el('p', { class: 'timeline-notice-text', text: entry.availabilityNotice || '来源受限或缺失' })
              : entry.summary
                ? el('p', { class: 'timeline-summary', text: entry.summary })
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
              entry.canOpenOriginal && entry.externalUrl
                ? el('a', {
                    class: 'timeline-link-btn',
                    href: entry.externalUrl,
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

function buildHighlightedSourceParagraph(originalText, quote) {
  const p = el('p', { class: 'watch-source-body' });
  if (!quote || !originalText) {
    p.textContent = originalText || '';
    return { node: p, matched: false };
  }
  const idx = originalText.indexOf(quote);
  if (idx === -1) {
    p.textContent = originalText;
    return { node: p, matched: false };
  }
  if (idx > 0) p.appendChild(document.createTextNode(originalText.slice(0, idx)));
  p.appendChild(el('mark', { class: 'active-quote', text: quote }));
  const afterIdx = idx + quote.length;
  if (afterIdx < originalText.length) {
    p.appendChild(document.createTextNode(originalText.slice(afterIdx)));
  }
  return { node: p, matched: true };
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

  // Left Column: Summary + Decision Actions + Citations
  conclusionPane.appendChild(
    el(
      'div',
      { class: 'trace-panel-heading' },
      el('span', { class: 'gov-meta', text: '行动建议与复核依据' }),
      el('span', { class: `status-badge ${statusMeta.tone}`, text: statusMeta.label }),
    ),
  );
  conclusionPane.appendChild(el('h2', { text: candidate.recommendation || item.title }));
  if (item.summary) {
    conclusionPane.appendChild(el('p', { class: 'trace-summary-text', text: item.summary }));
  }

  conclusionPane.appendChild(
    el(
      'dl',
      { class: 'trace-meta-grid' },
      el('div', {}, el('dt', { text: '对象' }), el('dd', { text: item.person_name || candidate.person || '--' })),
      el('div', {}, el('dt', { text: '项目 / 公司' }), el('dd', { text: [item.project_name || candidate.project, item.companyName].filter(Boolean).join(' · ') || '--' })),
      el('div', {}, el('dt', { text: '建议时间' }), el('dd', { class: 'tabular-nums', text: candidate.suggestedFollowupTime || '--' })),
      el('div', {}, el('dt', { text: '下一步' }), el('dd', { text: candidate.nextStep || '--' })),
    ),
  );

  if (item.review?.verificationAction || (candidate.unknowns || []).length > 0 || (candidate.conflictNotes || []).length > 0) {
    const notes = [
      ...(candidate.conflictNotes || []),
      ...(candidate.unknowns || []),
      item.review?.verificationAction ? `核实动作: ${item.review.verificationAction}` : null,
    ].filter(Boolean);
    conclusionPane.appendChild(
      el(
        'div',
        { class: 'inline-alert inline-alert-warn' },
        el('div', {}, notes.map((n) => el('p', { text: n }))),
      ),
    );
  }

  // Decision Execution Box
  const noteInput = el('input', {
    type: 'text',
    class: 'decision-note-input',
    placeholder: '可选：补充决策备注（如：已查已发送邮件，先补条款说明）',
    'aria-label': '决策备注',
  });
  const decisionBox = el(
    'div',
    { class: 'decision-box' },
    el(
      'div',
      { class: 'decision-box-header' },
      el('span', { text: '记录决定（携带幂等键）' }),
      el(
        'button',
        {
          type: 'button',
          class: 'btn-ghost btn-sm',
          text: '重放校验',
          onClick: async () => {
            try {
              const replay = await apiFetch(`/api/v1/work-items/${encodeURIComponent(item.id)}/replay`, {
                method: 'POST',
                body: JSON.stringify({ apply: true }),
              });
              showToast(`重放校验完成：状态 ${replay.replayedStatus}`);
              await openWorkItemEvidence(item.id, state.evidenceReturnTo, { pushHistory: false });
            } catch (err) {
              showToast(`重放校验失败: ${err.message}`, { error: true });
            }
          },
        },
      ),
    ),
    noteInput,
    el(
      'div',
      { class: 'decision-actions' },
      DECISION_ACTIONS.map((d) =>
        el('button', {
          type: 'button',
          class: d.cls,
          text: d.label,
          onClick: async (evt) => {
            const btn = evt.currentTarget;
            btn.disabled = true;
            const idempotencyKey = `ui-${item.id}-${d.action}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            try {
              const res = await apiFetch(`/api/v1/work-items/${encodeURIComponent(item.id)}/decisions`, {
                method: 'POST',
                headers: { 'Idempotency-Key': idempotencyKey },
                body: JSON.stringify({ action: d.action, note: noteInput.value.trim(), idempotencyKey }),
              });
              showToast(`已记录决定「${d.label}」，当前状态：${WORK_ITEM_STATUS[res.workItemStatus]?.label || res.workItemStatus}`);
              await openWorkItemEvidence(item.id, state.evidenceReturnTo, { pushHistory: false });
              loadBrief();
            } catch (err) {
              showToast(`记录决定失败: ${err.message}`, { error: true });
            } finally {
              btn.disabled = false;
            }
          },
        }),
      ),
    ),
  );

  if ((item.decisions || []).length > 0) {
    const latest = item.decisions[0];
    decisionBox.appendChild(
      el('p', {
        class: 'gov-meta tabular-nums',
        text: `最近决定：${latest.action}${latest.note ? ` (${latest.note})` : ''} · ${formatLocalTime(latest.created_at)}`,
      }),
    );
  }
  conclusionPane.appendChild(decisionBox);

  // Citations list
  conclusionPane.appendChild(
    el(
      'div',
      { class: 'citation-heading' },
      el('span', { text: '原文引用' }),
      el('b', { text: String(evidenceList.length) }),
    ),
  );

  const citeList = el('div', { class: 'trace-citation-list' });
  evidenceList.forEach((ev, idx) => {
    const active = idx === state.evidence.activeCitationIdx;
    const isUnauthorized = !ev.authorized || ev.availability === 'unauthorized';
    const quoteText = isUnauthorized
      ? '受限原文引用已隐藏（未授权或已撤权）'
      : ev.quote || '（无引文片段）';

    citeList.appendChild(
      el(
        'button',
        {
          type: 'button',
          class: `citation-card${active ? ' active' : ''}`,
          'aria-pressed': String(active),
          onClick: () => {
            state.evidence.activeCitationIdx = idx;
            state.evidence.activePane = 'sources';
            renderEvidenceView();
            const target = sourcesBody.querySelector(`[data-evidence-index="${idx}"]`);
            target?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          },
        },
        el('span', { class: 'citation-index tabular-nums', text: String(idx + 1).padStart(2, '0') }),
        el(
          'span',
          { class: 'citation-copy' },
          el('span', { class: 'citation-quote', text: quoteText }),
          el('span', {
            class: 'citation-source tabular-nums',
            text: `${ev.sourceName} · ${CHANNEL_LABELS[ev.channel] || ev.channel} · ${formatLocalTime(ev.occurredAt)}`,
          }),
        ),
        svgIcon('i-chevron', 14, 14),
      ),
    );
  });
  conclusionPane.appendChild(citeList);

  // Right Column: Original Sources & Draft Trigger
  sourcesBody.appendChild(
    el(
      'div',
      { class: 'source-pane-toolbar' },
      el(
        'div',
        { class: 'icon-label' },
        svgIcon('i-mail', 15, 15),
        el('span', { class: 'gov-meta', text: `共 ${evidenceList.length} 份关联原文` }),
      ),
      el(
        'div',
        { class: 'source-pane-actions' },
        el(
          'button',
          {
            type: 'button',
            class: 'btn-primary btn-sm icon-label',
            id: 'open-draft-btn',
            'aria-expanded': String(state.evidence.draftOpen),
            'aria-controls': 'draft-drawer',
            onClick: (evt) => openDraftDrawer(evt.currentTarget),
          },
          svgIcon('i-spark', 13, 13),
          el('span', { text: item.draft?.content ? '编辑草稿' : '起草回复' }),
        ),
      ),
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
    evidenceList.forEach((ev, idx) => {
      const isActive = activeCite && activeCite.id === ev.id;
      const isUnauthorized = !ev.authorized || ev.availability === 'unauthorized';
      const isMissing = ev.availability === 'missing';

      if (isUnauthorized) {
        sourcesBody.appendChild(
          el(
            'section',
            {
              class: `watch-source-excerpt is-unauthorized${isActive ? ' is-active' : ''}`,
              dataset: { evidenceIndex: idx },
            },
            el(
              'div',
              { class: 'watch-source-heading' },
              el('h3', { text: `${ev.sourceName} · ${CHANNEL_LABELS[ev.channel] || ev.channel}` }),
              el('span', { class: 'status-badge tone-error', text: '未授权 / 已撤权' }),
            ),
            el('p', {
              class: 'timeline-notice-text',
              text: ev.availabilityNotice || '该来源未授权或已被撤权，受限原文及引文已按保密边界隐藏。',
            }),
          ),
        );
        return;
      }

      if (isMissing) {
        sourcesBody.appendChild(
          el(
            'section',
            {
              class: `watch-source-excerpt is-missing${isActive ? ' is-active' : ''}`,
              dataset: { evidenceIndex: idx },
            },
            el(
              'div',
              { class: 'watch-source-heading' },
              el('h3', { text: `${ev.sourceName} · ${CHANNEL_LABELS[ev.channel] || ev.channel}` }),
              el('time', { class: 'gov-meta tabular-nums', text: formatLocalTime(ev.occurredAt) }),
            ),
            el('p', {
              class: 'timeline-notice-text',
              text: ev.availabilityNotice || '原文文件缺失或定位失效，仅保留已授权引用。',
            }),
            ev.quote ? el('blockquote', { class: 'watch-source-body', text: `已提取引文：${ev.quote}` }) : null,
          ),
        );
        return;
      }

      const { node: bodyNode, matched } = buildHighlightedSourceParagraph(ev.originalText || '', ev.quote);
      sourcesBody.appendChild(
        el(
          'section',
          {
            class: `watch-source-excerpt${isActive ? ' is-active' : ''}`,
            dataset: { evidenceIndex: idx },
          },
          el(
            'div',
            { class: 'watch-source-heading' },
            el('h3', { text: `${ev.sourceName} · ${CHANNEL_LABELS[ev.channel] || ev.channel}` }),
            el('time', { class: 'gov-meta tabular-nums', datetime: ev.occurredAt, text: formatLocalTime(ev.occurredAt) }),
          ),
          el('div', {
            class: 'watch-source-meta',
            text: [
              ev.sender?.displayName ? `发送方: ${ev.sender.displayName}` : null,
              ev.metadata?.subject ? `主题: ${ev.metadata.subject}` : null,
              `版本: v${ev.version || 1}`,
            ]
              .filter(Boolean)
              .join(' · '),
          }),
          !matched && ev.quote
            ? el('p', {
                class: 'inline-alert inline-alert-warn',
                text: `原句定位未精确命中原文段落，已保留完整原文。引文：「${ev.quote}」`,
              })
            : null,
          bodyNode,
        ),
      );
    });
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
  $('open-draft-btn')?.setAttribute('aria-expanded', 'true');
  $('draft-textarea').focus({ preventScroll: true });
}

function closeDraftDrawer({ restoreFocus = true } = {}) {
  if (!state.evidence.draftOpen) return;
  state.evidence.draftOpen = false;
  $('draft-backdrop').hidden = true;
  $('draft-drawer').hidden = true;
  $('open-draft-btn')?.setAttribute('aria-expanded', 'false');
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

// ── Governance Drawer: Connections, Identity Suggestions, Notifications ───────
async function refreshGovernanceData() {
  try {
    const [connRes, sugRes, notifRes] = await Promise.all([
      apiFetch('/api/v1/connections'),
      apiFetch('/api/v1/identity-suggestions'),
      apiFetch('/api/v1/notifications?limit=30'),
    ]);
    state.governance.connections = connRes.connections || [];
    state.governance.suggestions = sugRes.suggestions || [];
    state.governance.notifications = notifRes.notifications || [];

    const syncTimes = state.governance.connections
      .map((c) => c.lastSyncedAt)
      .filter(Boolean)
      .sort();
    if (syncTimes.length > 0) {
      state.lastSyncAt = syncTimes[syncTimes.length - 1];
    }

    updateSyncDisplay();
    if (state.governance.open) renderGovernanceBody();
  } catch (err) {
    if (err.status === 401) return;
  }
}

function openGovernanceDrawer(tab = 'connections', triggerEl = null) {
  state.governance.open = true;
  state.governance.tab = tab;
  state.governance.triggerEl = triggerEl || document.activeElement;
  $('governance-backdrop').hidden = false;
  $('governance-drawer').hidden = false;
  renderGovernanceBody();
  $('governance-close-btn').focus({ preventScroll: true });
}

function closeGovernanceDrawer() {
  if (!state.governance.open) return;
  state.governance.open = false;
  $('governance-backdrop').hidden = true;
  $('governance-drawer').hidden = true;
  state.governance.triggerEl?.focus?.({ preventScroll: true });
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
    if (conns.length === 0) {
      body.appendChild(el('p', { class: 'gov-meta', text: '暂未配置来源连接。' }));
      return;
    }
    for (const conn of conns) {
      const cov = COVERAGE_META[conn.coverageStatus] || { label: conn.coverageStatus, tone: 'tone-neutral' };
      const isRevoked = conn.status === 'revoked';
      body.appendChild(
        el(
          'div',
          { class: 'gov-card' },
          el(
            'div',
            { class: 'gov-card-head' },
            el('h3', { text: `${conn.displayName} (${CHANNEL_LABELS[conn.channel] || conn.channel})` }),
            el('span', {
              class: `status-badge ${isRevoked ? 'tone-error' : cov.tone}`,
              text: isRevoked ? '已撤权' : cov.label,
            }),
          ),
          el('div', {
            class: 'gov-meta tabular-nums',
            text: `连接状态: ${conn.status} · 已入库: ${conn.sourceCount || 0} 条 · 最近同步: ${formatLocalTime(conn.lastSyncedAt)}`,
          }),
          (conn.cursors || []).map((c) =>
            el('div', {
              class: 'gov-meta',
              text: `范围 ${c.scopeKey}: 覆盖 ${COVERAGE_META[c.coverageStatus]?.label || c.coverageStatus}`,
            }),
          ),
          el(
            'div',
            { class: 'gov-actions' },
            el('button', {
              type: 'button',
              class: 'btn-secondary btn-sm',
              text: '连通探测',
              onClick: async () => {
                try {
                  const res = await apiFetch(`/api/v1/connections/${encodeURIComponent(conn.id)}/probe`, {
                    method: 'POST',
                    body: JSON.stringify({}),
                  });
                  showToast(`探测完成 (${conn.displayName}): ${res.connectionStatus}`);
                } catch (err) {
                  showToast(`探测结果: ${err.message}`, { error: true });
                }
                await refreshGovernanceData();
              },
            }),
            el('button', {
              type: 'button',
              class: 'btn-secondary btn-sm',
              text: '同步此来源',
              onClick: async () => {
                try {
                  await apiFetch(`/api/v1/connections/${encodeURIComponent(conn.id)}/sync`, {
                    method: 'POST',
                    body: JSON.stringify({}),
                  });
                  showToast(`已同步 ${conn.displayName}`);
                  await Promise.all([refreshGovernanceData(), loadBrief(), loadPeople()]);
                } catch (err) {
                  showToast(`同步跳过或失败: ${err.message}`, { error: true });
                }
              },
            }),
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

  // Notifications tab
  const notifications = state.governance.notifications;
  if (notifications.length === 0) {
    body.appendChild(el('p', { class: 'gov-meta', text: '暂无个人提醒投递记录。' }));
    return;
  }
  const statusMap = {
    delivered: { label: '已送达', tone: 'tone-green' },
    unknown: { label: '结果未知', tone: 'tone-gold' },
    failed: { label: '发送失败', tone: 'tone-error' },
    pending: { label: '投递中', tone: 'tone-neutral' },
  };
  for (const n of notifications) {
    const meta = statusMap[n.status] || { label: n.status, tone: 'tone-neutral' };
    body.appendChild(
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
async function loadAuthenticatedWorkspace() {
  hideAuthGate();
  await Promise.all([refreshGovernanceData(), loadBrief(), loadPeople()]);

  if (state.pendingDeepWorkItemId) {
    const wiId = state.pendingDeepWorkItemId;
    state.pendingDeepWorkItemId = null;
    await openWorkItemEvidence(wiId, 'brief', { pushHistory: false });
  } else {
    const params = new URLSearchParams(window.location.search);
    const viewParam = params.get('view');
    if (viewParam === 'relationships') {
      switchScreen('relationships', { pushHistory: false });
    } else {
      switchScreen('brief', { pushHistory: false });
    }
  }
}

async function initApp() {
  const params = new URLSearchParams(window.location.search);
  const deepWorkItem = params.get('workItem');
  if (deepWorkItem) state.pendingDeepWorkItemId = deepWorkItem;

  $('account-device-label').textContent = state.deviceName;
  $('menu-device-name').textContent = state.deviceName;

  try {
    const health = await fetch('/api/v1/health').then((r) => r.json());
    state.requireAuth = Boolean(health?.requireAuth);
  } catch {
    state.requireAuth = false;
  }

  if (state.requireAuth && !state.token) {
    showAuthGate();
    return;
  }

  try {
    await apiFetch('/api/v1/brief?status=pending');
    state.authenticated = true;
    await loadAuthenticatedWorkspace();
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

  document.querySelectorAll('[data-action="open-governance"]').forEach((btn) => {
    btn.addEventListener('click', () => openGovernanceDrawer('connections', btn));
  });

  $('topbar-governance-btn').addEventListener('click', (e) => {
    openGovernanceDrawer('connections', e.currentTarget);
  });

  $('evidence-back-btn').addEventListener('click', () => {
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

  // Topbar sync trigger
  $('topbar-sync-btn').addEventListener('click', async () => {
    state.syncStatus = 'syncing';
    updateSyncDisplay();
    try {
      await apiFetch('/api/v1/sync', { method: 'POST', body: JSON.stringify({}) });
      state.lastSyncAt = new Date().toISOString();
      state.syncStatus = 'ready';
      showToast('全部来源已完成同步');
      await Promise.all([refreshGovernanceData(), loadBrief(), loadPeople()]);
    } catch (err) {
      state.syncStatus = 'error';
      showToast(`同步未完成（保留上次成功状态）: ${err.message}`, { error: true });
      updateSyncDisplay();
    }
  });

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
  const accountMenu = $('account-menu-panel');
  const closeAccountMenu = () => {
    accountMenu.hidden = true;
    accountBtn.setAttribute('aria-expanded', 'false');
  };
  accountBtn.addEventListener('click', () => {
    const nextOpen = accountMenu.hidden;
    accountMenu.hidden = !nextOpen;
    accountBtn.setAttribute('aria-expanded', String(nextOpen));
  });
  $('account-menu-close').addEventListener('click', () => {
    closeAccountMenu();
    accountBtn.focus();
  });
  document.querySelectorAll('[data-governance-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeAccountMenu();
      openGovernanceDrawer(btn.dataset.governanceTab, accountBtn);
    });
  });
  $('menu-auth-action').addEventListener('click', () => {
    closeAccountMenu();
    showAuthGate();
  });
  $('mobile-auth-btn').addEventListener('click', () => showAuthGate());

  // Governance drawer events
  $('governance-close-btn').addEventListener('click', closeGovernanceDrawer);
  $('governance-backdrop').addEventListener('click', closeGovernanceDrawer);
  document.querySelectorAll('[data-gov-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.governance.tab = btn.dataset.govTab;
      renderGovernanceBody();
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
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//BriefDesk//Followup//CN',
      'BEGIN:VEVENT',
      `DTSTART:${toIcsUtc(start)}`,
      `DTEND:${toIcsUtc(end)}`,
      `SUMMARY:${title}`,
      `DESCRIPTION:时区参考 ${tz}`,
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
    } else if (state.governance.open) {
      closeGovernanceDrawer();
    } else if (!accountMenu.hidden) {
      closeAccountMenu();
      accountBtn.focus();
    }
  });

  document.addEventListener('pointerdown', (e) => {
    if (!accountMenu.hidden && !accountMenu.contains(e.target) && !accountBtn.contains(e.target)) {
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
    } else if (view === 'relationships') {
      switchScreen('relationships', { pushHistory: false });
      loadPeople();
    } else {
      switchScreen('brief', { pushHistory: false });
      loadBrief();
    }
  });
}

bindEvents();
initApp();
