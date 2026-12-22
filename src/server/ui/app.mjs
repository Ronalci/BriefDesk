import {
  $,
  clearNode,
  createJianIllustration,
  displayWorkItemTitle,
  downloadCalendarIcs,
  el,
  formatLocalTime,
  formatMeetingRange,
  initialsOf,
  safeHttpUrl,
  showToast,
  svgIcon,
} from './dom.mjs';
import {
  renderEvidenceView as renderEvidenceViewModule,
  updateEvidenceActivePane,
} from './evidence.mjs';
import {
  renderContactList as renderContactListModule,
  renderContactRecord,
  renderEmptyPersonDetail,
  renderPersonDetail as renderPersonDetailModule,
  sortContactsList,
} from './relationships.mjs';
import {
  renderAuditTrailView,
  renderMcpSetupView,
  renderModelSettingsView,
} from './model-mcp.mjs';
import {
  createConnectionManageControls,
  discoverFeishuChats,
  MAIL_DRIVER_MARKS,
  MAIL_PRESETS,
  MAIL_PRESET_LABELS,
  renderConnectionScheduleBar,
  renderGlobalSyncScheduleCard,
  renderWebhookConnectionCard,
  setSourceFormOpen,
  setSourceFormTab,
  submitDingtalkConnection,
  submitFeishuConnection,
  submitMailConnection,
  submitWebhookConnection,
  submitWecomConnection,
  testDraftSourceConnection,
  updateMailFormFields,
} from './sources.mjs';
import {
  BALL_IN_COURT_LABELS,
  BRIEF_DELIVERY_LABELS,
  BRIEF_DELIVERY_REASONS,
  CHANNEL_LABELS,
  CONTACT_TIER_META,
  COVERAGE_META,
  DECISION_ACTIONS,
  DEVICE_STORAGE_KEY,
  TOKEN_STORAGE_KEY,
  WORK_ITEM_STATUS,
  resetTransientState,
  resolveApiPath,
  setBoundedMapEntry,
  state,
} from './state.mjs';

// ── API Client & Auth State ───────────────────────────────────────────────────
async function apiFetch(path, options = {}) {
  const resolvedPath = resolveApiPath(path);
  const headers = new Headers(options.headers || {});
  if (state.token) {
    headers.set('Authorization', `Bearer ${state.token}`);
  }
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json; charset=utf-8');
  }

  const response = await fetch(resolvedPath, {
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
  const canDismiss = !state.requireAuth || Boolean(state.token);
  const backWrap = $('auth-gate-back-wrap');
  if (backWrap) backWrap.hidden = !canDismiss;
  const titleEl = $('auth-gate-title');
  const subtitleEl = $('auth-gate-subtitle');
  const advDetails = $('auth-advanced-details');
  const advSummary = $('auth-advanced-summary');
  const backBtn = $('auth-gate-back-btn');
  const pairSubmitBtn = $('auth-pairing-submit-btn');
  const tokenSubmitBtn = $('auth-token-submit-btn');
  if (!state.requireAuth) {
    $('topbar-title').textContent = '设备与配对';
    if (titleEl) titleEl.textContent = '当前为本机免登模式';
    if (subtitleEl) {
      subtitleEl.textContent =
        '本机免登模式，无需配对即可访问。开启登录保护后，可在此输入配对码或会话令牌。';
    }
    if (advDetails) advDetails.open = false;
    if (advSummary) advSummary.textContent = '需要输入配对码或会话令牌？';
    if (backBtn) backBtn.className = 'btn-primary';
    if (pairSubmitBtn) pairSubmitBtn.className = 'btn-secondary';
    if (tokenSubmitBtn) tokenSubmitBtn.className = 'btn-secondary';
  } else {
    $('topbar-title').textContent = '登录验证';
    if (titleEl) titleEl.textContent = '登录 BriefDesk';
    if (subtitleEl) {
      subtitleEl.textContent =
        '输入一次性配对码或会话令牌登录。';
    }
    if (advDetails) advDetails.open = true;
    if (advSummary) advSummary.textContent = '选择登录方式';
    if (backBtn) backBtn.className = 'btn-ghost';
    if (pairSubmitBtn) pairSubmitBtn.className = 'btn-primary';
    if (tokenSubmitBtn) tokenSubmitBtn.className = 'btn-primary';
    $('menu-auth-state').textContent = '待配对';
  }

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
  renderWorkspaceStatusBanners();
}

function updateModeChrome() {
  const isDemo = Boolean(state.sampleData);
  const pill = $('workspace-mode-pill');
  const pillLabel = $('workspace-mode-label');
  const pillHint = $('workspace-mode-hint');
  if (pill && pillLabel) {
    pill.classList.toggle('is-demo', isDemo);
    pillLabel.textContent = isDemo ? '样例模式' : '真实工作区';
    if (pillHint) {
      if (isDemo) {
        pillHint.textContent = state.demoPreviewAvailable ? '返回真实' : '虚构';
        pillHint.hidden = false;
      } else {
        pillHint.textContent = '切换样例';
        pillHint.hidden = !state.demoPreviewAvailable;
      }
    }
    pill.title = isDemo
      ? (state.demoPreviewAvailable ? '当前为虚构样例预览，点击返回真实工作区' : '当前为独立样例模式（退出后数据不保存）')
      : (state.demoPreviewAvailable ? '当前为持久化真实工作区，点击查看样例' : '当前为本地持久化真实工作区');
  }

  const menuSwitch = $('menu-mode-switch');
  const menuSwitchLabel = $('menu-mode-switch-label');
  if (menuSwitch && menuSwitchLabel) {
    if (isDemo) {
      menuSwitchLabel.textContent = state.demoPreviewAvailable ? '返回真实工作区' : '如何启动真实工作区';
      menuSwitch.hidden = false;
    } else {
      menuSwitchLabel.textContent = '查看样例';
      menuSwitch.hidden = !state.demoPreviewAvailable;
    }
  }

  const sampleOpt = $('sample-mode-option');
  if (sampleOpt) {
    sampleOpt.hidden = isDemo || !state.demoPreviewAvailable;
  }

  const sampleBannerLink = $('sample-workspace-link');
  const sampleCopy = $('sample-mode-copy');
  if (sampleBannerLink) {
    sampleBannerLink.textContent = state.demoPreviewAvailable ? '返回真实工作区' : '如何启动真实工作区';
  }
  if (sampleCopy) {
    sampleCopy.textContent = state.demoPreviewAvailable
      ? '当前展示虚构演示数据，不会影响您的真实工作区；随时可一键返回。'
      : '当前为独立样例进程（虚构数据，停止即清理）；点开一条事项可体验原文溯源与草稿。';
  }

  const authStateEl = $('menu-auth-state');
  if (authStateEl) {
    authStateEl.textContent = isDemo
      ? '样例'
      : state.requireAuth ? '已配对' : '本地模式';
  }
}

function hideAuthGate() {
  $('auth-gate').hidden = true;
  $('auth-error-msg').hidden = true;
  updateModeChrome();
  renderWorkspaceStatusBanners();
}

function applyHealthRuntimeState(health) {
  if (!health || typeof health !== 'object') return;
  if (health.worker && typeof health.worker.running === 'boolean') {
    state.workerRunning = health.worker.running;
  }
  if (health.model && typeof health.model === 'object') {
    state.modelProvider = String(health.model.provider || 'mock');
    state.modelIsMock =
      typeof health.model.isMock === 'boolean'
        ? health.model.isMock
        : state.modelProvider === 'mock';
  }
  renderWorkspaceStatusBanners();
}

async function refreshHealthRuntimeState({ showFeedback = false } = {}) {
  try {
    const health = await fetch('/api/v1/health').then((r) => r.json());
    applyHealthRuntimeState(health);
    if (showFeedback) {
      showToast(state.workerRunning ? '后台同步进程运行正常' : '暂未检测到后台同步进程，请在终端运行 npm run start:worker 或 npm run start:all', {
        error: !state.workerRunning,
      });
    }
  } catch {
    if (showFeedback) showToast('检查后台状态失败，请稍后重试', { error: true });
  }
}

function renderWorkspaceStatusBanners() {
  const host = $('workspace-status-banners');
  if (!host) return;
  clearNode(host);
  const authVisible = !$('auth-gate')?.hidden;
  if (state.sampleData || authVisible) {
    host.hidden = true;
    return;
  }

  const showWorkerBanner =
    !state.workerRunning &&
    (state.connectionCount > 0 || (state.activeScreen === 'governance' && state.governance.tab === 'connections'));
  const showMockBanner =
    state.modelIsMock &&
    !state.dismissedModelNotice &&
    !(state.activeScreen === 'governance' && state.governance.tab === 'model');

  if (!showWorkerBanner && !showMockBanner) {
    host.hidden = true;
    return;
  }

  if (showWorkerBanner) {
    host.appendChild(
      el('div', { class: 'status-banner tone-warn', role: 'status', id: 'worker-offline-banner' },
        el('div', { class: 'status-banner-copy' },
          el('strong', { text: '后台同步未启动：' }),
          '请运行 ',
          el('code', { text: 'npm run start:worker' }),
          '，或用 ',
          el('code', { text: 'npm run start:all' }),
          ' 一键启动。',
        ),
        el('div', { class: 'status-banner-actions' },
          el('button', {
            type: 'button',
            class: 'btn-secondary btn-sm',
            text: '重新检查',
            onClick: () => void refreshHealthRuntimeState({ showFeedback: true }),
          }),
        ),
      ),
    );
  }

  if (showMockBanner) {
    host.appendChild(
      el('div', { class: 'status-banner tone-info', role: 'status', id: 'mock-model-banner' },
        el('div', { class: 'status-banner-copy' },
          el('strong', { text: '未配置真实 AI 模型：' }),
          '当前为离线模拟，仅用于体验流程。',
        ),
        el('div', { class: 'status-banner-actions' },
          el('button', {
            type: 'button',
            class: 'btn-primary btn-sm',
            id: 'banner-config-model-btn',
            text: '配置模型',
            onClick: () => openGovernancePage('model'),
          }),
          el('button', {
            type: 'button',
            class: 'btn-ghost btn-sm',
            text: '暂不提醒',
            onClick: () => {
              state.dismissedModelNotice = true;
              renderWorkspaceStatusBanners();
            },
          }),
        ),
      ),
    );
  }

  host.hidden = false;
}

function setSessionToken(token, deviceName = 'BriefDesk Web Console') {
  state.token = String(token || '').trim();
  state.deviceName = deviceName || 'BriefDesk Web Console';
  if (state.token) {
    localStorage.setItem(TOKEN_STORAGE_KEY, state.token);
    localStorage.setItem(DEVICE_STORAGE_KEY, state.deviceName);
  } else {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    resetTransientState();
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
  const mobSources = $('mobile-nav-sources');

  const isGov = screen === 'governance';

  navBrief.classList.toggle('active', highlightTarget === 'brief');
  navRel.classList.toggle('active', highlightTarget === 'relationships');
  mobBrief.classList.toggle('active', highlightTarget === 'brief');
  mobRel.classList.toggle('active', highlightTarget === 'relationships');
  mobSources?.classList.toggle('active', isGov);

  for (const [node, active] of [
    [navBrief, highlightTarget === 'brief'],
    [mobBrief, highlightTarget === 'brief'],
    [navRel, highlightTarget === 'relationships'],
    [mobRel, highlightTarget === 'relationships'],
    [mobSources, isGov],
  ]) {
    if (!node) continue;
    if (active) node.setAttribute('aria-current', 'page');
    else node.removeAttribute('aria-current');
  }

  $('screen-brief').hidden = screen !== 'brief';
  $('screen-relationships').hidden = screen !== 'relationships';
  $('screen-contact-record').hidden = screen !== 'contact-record';
  $('screen-governance').hidden = screen !== 'governance';
  $('screen-evidence').hidden = screen !== 'evidence';
  const isFirstRun = !state.sampleData && state.connectionCount === 0;
  $('brief-search-form').hidden = screen !== 'brief' || isFirstRun;
  $('account-trigger').classList.toggle('is-active', isGov);

  const backBtn = $('evidence-back-btn');
  const topbarIcon = $('topbar-icon');
  const topbarTitle = $('topbar-title');

  if (screen === 'brief') {
    backBtn.hidden = true;
    topbarIcon.className = 'topbar-icon assistant-icon';
    clearNode(topbarIcon);
    topbarIcon.appendChild(svgIcon('i-brief-assistant', 18, 18));
    topbarTitle.textContent = '简报';
  } else if (screen === 'relationships') {
    backBtn.hidden = true;
    topbarIcon.className = 'topbar-icon contact-icon';
    clearNode(topbarIcon);
    topbarIcon.appendChild(svgIcon('i-contact-followup', 18, 18));
    topbarTitle.textContent = '联系人';
  } else if (screen === 'contact-record') {
    backBtn.hidden = false;
    $('evidence-back-label').textContent = '联系人';
    backBtn.setAttribute('aria-label', '返回联系人');
    topbarIcon.className = 'topbar-icon contact-icon';
    clearNode(topbarIcon);
    topbarIcon.appendChild(svgIcon('i-contact-followup', 18, 18));
    topbarTitle.textContent = '联系人资料';
  } else if (screen === 'governance') {
    backBtn.hidden = false;
    const returnLabel = state.governance.returnTo === 'relationships' ? '联系人' : '简报';
    $('evidence-back-label').textContent = returnLabel;
    backBtn.setAttribute(
      'aria-label',
      state.governance.returnTo === 'relationships' ? '返回联系人' : '返回简报',
    );
    topbarIcon.className = 'topbar-icon evidence-icon';
    clearNode(topbarIcon);
    const govTab = state.governance.tab || 'connections';
    const govIcon = govTab === 'identity'
      ? 'i-people'
      : govTab === 'notifications'
        ? 'i-bell'
        : govTab === 'model'
          ? 'i-spark'
          : govTab === 'mcp'
            ? 'i-sliders'
            : govTab === 'audit'
              ? 'i-shield'
              : 'i-refresh';
    topbarIcon.appendChild(svgIcon(govIcon, 18, 18));
    topbarTitle.textContent = govTab === 'identity'
      ? '身份确认'
      : govTab === 'notifications'
        ? '简报与提醒'
        : govTab === 'model'
          ? 'AI 模型'
          : govTab === 'mcp'
            ? 'MCP 接入'
            : govTab === 'audit'
              ? '安全记录'
              : '来源与同步';
  } else {
    backBtn.hidden = false;
    const returnLabel = state.evidenceReturnTo === 'relationships' ? '联系人' : '简报';
    $('evidence-back-label').textContent = returnLabel;
    backBtn.setAttribute(
      'aria-label',
      state.evidenceReturnTo === 'relationships' ? '返回联系人' : '返回简报',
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
  const gapCount = conns.filter((c) => ['gap', 'partial'].includes(coverage(c)) || ['revoked', 'error'].includes(c.status)).length;
  const healthyCount = conns.length - gapCount;
  $('statusbar-coverage').textContent =
    conns.length === 0
      ? '来源覆盖: 暂未接入来源'
      : `来源 ${healthyCount}/${conns.length} 正常${gapCount > 0 ? ` · ${gapCount} 项待检查` : ''}`;

  const sugCount = state.governance.loaded
    ? (state.governance.suggestions || []).length
    : (state.governance.pendingSuggestionCount ?? 0);
  const alertCount = sugCount + gapCount;
  const accountBadge = $('account-alert-count');
  const breakdownParts = [];
  if (gapCount > 0) breakdownParts.push(`${gapCount} 项来源需检查`);
  if (sugCount > 0) breakdownParts.push(`${sugCount} 条身份待确认`);
  const breakdownText = breakdownParts.length ? breakdownParts.join(' · ') : '';
  if (accountBadge) {
    accountBadge.textContent = String(alertCount);
    accountBadge.hidden = alertCount === 0;
    accountBadge.title = breakdownText;
  }
  const settingsLabel = alertCount ? `系统设置（${breakdownText}）` : '系统设置';
  $('account-trigger')?.setAttribute('aria-label', settingsLabel);
  $('account-trigger')?.setAttribute('title', settingsLabel);
  $('mobile-auth-btn')?.setAttribute('aria-label', settingsLabel);
  if ($('menu-connections-badge')) {
    $('menu-connections-badge').textContent = String(gapCount);
    $('menu-connections-badge').hidden = gapCount === 0;
  }
  if ($('menu-identity-badge')) {
    $('menu-identity-badge').textContent = String(sugCount);
    $('menu-identity-badge').hidden = sugCount === 0;
  }

  $('gov-tab-conn-count').textContent = String(conns.length);
  $('gov-tab-id-count').textContent = String(sugCount);
  $('gov-tab-notif-count').textContent = String((state.governance.notifications || []).length);
}

function updateBrowserUrl(replace = false) {
  const url = new URL(window.location.href);
  url.searchParams.delete('person');
  if (state.demoOverlayActive) {
    url.searchParams.set('mode', 'demo');
  } else {
    url.searchParams.delete('mode');
  }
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
      const govView = state.governance.tab === 'identity'
        ? 'identity'
        : state.governance.tab === 'notifications'
          ? 'notifications'
          : state.governance.tab === 'model'
            ? 'model'
            : state.governance.tab === 'mcp'
              ? 'mcp'
              : state.governance.tab === 'audit'
                ? 'audit'
                : 'sources';
      url.searchParams.set('view', govView);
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
        sort: state.brief.sort || 'priority',
        q: state.brief.q,
      });
      if (state.brief.tierFilter) params.set('tier', state.brief.tierFilter);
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
            el('span', { class: 'contact-name-line' },
              el('span', { class: 'contact-name', text: primaryHeading }),
              item.effectiveTier
                ? el('span', {
                    class: `tier-badge is-compact ${(CONTACT_TIER_META[item.effectiveTier] || CONTACT_TIER_META.B).tone}`,
                    title: `综合优先级等级 ${item.effectiveTier} 级${Number.isFinite(item.priorityScore) ? ` · 评分 ${item.priorityScore}` : ''}`,
                    text: item.effectiveTier,
                  })
                : null,
            ),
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
          !done && item.ballInCourt === 'awaiting_me'
            ? el('span', { class: 'item-inline-state is-ball-me', text: BALL_IN_COURT_LABELS.awaiting_me.label })
            : null,
          !done && item.manualPriority === 'boost'
            ? el('span', { class: 'item-inline-state is-boost', text: '人工置顶' })
            : null,
          item.personLocked
            ? el('span', { class: 'item-inline-state', text: '已锁归属' })
            : null,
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
  document.querySelectorAll('.brief-sort-switch button').forEach((btn) => {
    const active = btn.dataset.sort === (state.brief.sort || 'priority');
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  document.querySelectorAll('[data-brief-tier]').forEach((btn) => {
    const active = btn.dataset.briefTier === (state.brief.tierFilter || '');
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
  const frag = document.createDocumentFragment();
  for (const source of calendar.sources) {
    const text = source.status === 'complete'
      ? source.dateKey + ' · ' + source.timezone + ' · 同步于 ' + formatLocalTime(source.syncedAt)
      : warnings[source.reason] || '等待今天的日历同步';
    frag.appendChild(el('p', { class: 'gov-meta', text: source.name + ' · ' + text }));
  }
  if (calendar.meetings.length === 0 && calendar.sources.every((source) => source.status === 'complete')) {
    frag.appendChild(el('p', { class: 'gov-meta', text: '已同步的日历今天没有可显示的会议。' }));
  }
  for (const meeting of calendar.meetings) {
    const when = meeting.allDay
      ? '全天'
      : formatMeetingRange(meeting.startsAt, meeting.endsAt, meeting.timezone);
    frag.appendChild(el('article', { class: 'brief-meeting' },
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
  content.appendChild(frag);
}

function openFirstConnection(tab = 'mail') {
  openGovernancePage('connections', $('onboarding-connect-btn'));
  setMailForm(true, tab);
}

function renderBrief({ restoreFocusId = null } = {}) {
  syncBriefControlsUi();
  renderTodayMeetings(state.brief.data.calendar);
  const counts = state.brief.data.counts || {};
  const isSearching = Boolean(state.brief.q.trim());
  const pendingCount = counts.pending ?? 0;
  const completedCount = counts.completed ?? 0;
  $('count-pending').textContent = String(pendingCount);
  $('count-completed').textContent = String(completedCount);
  if (!isSearching) {
    $('nav-brief-count').textContent = String(pendingCount);
  }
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
    list.appendChild(
      el('section', { class: 'home-channel-catalog', 'aria-label': '接入信息来源' },
        el('div', { class: 'home-channel-head' },
          el('h3', { text: '选择要接入的来源' }),
          el('p', { text: '接入后可在「来源与同步」查看状态与同步频率，凭证仅存本机。' }),
        ),
        el('div', { class: 'source-catalog-grid' },
          el('button', {
            type: 'button',
            class: 'source-catalog-card is-action',
            id: 'home-connect-mail-btn',
            onClick: () => openFirstConnection('mail'),
          },
          el('div', { class: 'source-catalog-head' },
            el('span', { class: 'source-catalog-badge tone-blue', 'aria-hidden': 'true', text: 'MAIL' }),
            el('div', {},
              el('h4', { text: '工作邮箱' }),
              el('span', { class: 'source-catalog-sub', text: '腾讯企业邮 · M365 · Gmail · IMAP' }),
            ),
          ),
          el('p', { text: '支持腾讯企业邮一键预设与只读同步，不会改变邮件未读状态。' }),
          el('div', { class: 'source-catalog-foot' },
            el('span', { class: 'btn-primary btn-sm', text: '添加邮箱' }),
          ),
          ),
          el('button', {
            type: 'button',
            class: 'source-catalog-card is-action',
            id: 'home-connect-feishu-btn',
            onClick: () => openFirstConnection('feishu'),
          },
          el('div', { class: 'source-catalog-head' },
            el('span', { class: 'source-catalog-badge tone-green', 'aria-hidden': 'true', text: '飞书' }),
            el('div', {},
              el('h4', { text: '飞书项目群' }),
              el('span', { class: 'source-catalog-sub', text: '长连接免公网域名' }),
            ),
          ),
          el('p', { text: '填入飞书 App ID 与 App Secret，自动回溯项目群消息与云文档引用。' }),
          el('div', { class: 'source-catalog-foot' },
            el('span', { class: 'btn-secondary btn-sm', text: '连接飞书' }),
          ),
          ),
          el('button', {
            type: 'button',
            class: 'source-catalog-card is-action',
            id: 'home-connect-dingtalk-btn',
            onClick: () => openFirstConnection('dingtalk'),
          },
          el('div', { class: 'source-catalog-head' },
            el('span', { class: 'source-catalog-badge tone-blue', 'aria-hidden': 'true', text: '钉钉' }),
            el('div', {},
              el('h4', { text: '钉钉群聊' }),
              el('span', { class: 'source-catalog-sub', text: 'Stream 长连接免公网域名' }),
            ),
          ),
          el('p', { text: '钉钉应用机器人设为 Stream 模式，内网直连实时接收群聊消息。' }),
          el('div', { class: 'source-catalog-foot' },
            el('span', { class: 'btn-secondary btn-sm', text: '连接钉钉' }),
          ),
          ),
          el('button', {
            type: 'button',
            class: 'source-catalog-card is-action',
            id: 'home-connect-wecom-btn',
            onClick: () => openFirstConnection('wecom'),
          },
          el('div', { class: 'source-catalog-head' },
            el('span', { class: 'source-catalog-badge tone-gold', 'aria-hidden': 'true', text: '企微' }),
            el('div', {},
              el('h4', { text: '企业微信' }),
              el('span', { class: 'source-catalog-sub', text: '会话内容存档' }),
            ),
          ),
          el('p', { text: '通过本地会话存档服务同步企微外部客户群消息与联系人备注。' }),
          el('div', { class: 'source-catalog-foot' },
            el('span', { class: 'btn-secondary btn-sm', text: '连接企业微信' }),
          ),
          ),
          el('button', {
            type: 'button',
            class: 'source-catalog-card is-action',
            id: 'home-connect-webhook-btn',
            onClick: () => openFirstConnection('webhook'),
          },
          el('div', { class: 'source-catalog-head' },
            el('span', { class: 'source-catalog-badge tone-neutral', 'aria-hidden': 'true', text: 'HOOK' }),
            el('div', {},
              el('h4', { text: 'Webhook 推送' }),
              el('span', { class: 'source-catalog-sub', text: '脚本 · 告警 · 外部 Agent' }),
            ),
          ),
          el('p', { text: '生成专属接收地址与密钥，随时推送外部进展或调研汇报。' }),
          el('div', { class: 'source-catalog-foot' },
            el('span', { class: 'btn-secondary btn-sm', text: '添加 Webhook' }),
          ),
          ),
        ),
      ),
    );
    return;
  }

  if (items.length === 0) {
    const hasSearch = Boolean(state.brief.q.trim());
    const isCompletedTab = state.brief.status === 'completed';
    list.appendChild(
      el(
        'div',
        { class: 'empty-state' },
        createJianIllustration(),
        el('h3', {
          text: hasSearch
            ? '当前搜索下没有匹配的事项'
            : isCompletedTab
              ? '还没有已完成的事项'
              : '尚无待处理的简报事项',
        }),
        el('p', {
          text: hasSearch
            ? '可以清除搜索关键词，或切换到「已完成」查看历史记录。'
            : isCompletedTab
              ? '处理完待办并标记完成后，事项会归档到这里。'
              : '已连接的来源还没有生成待处理事项，可以同步来源或查看覆盖状态。',
        }),
        el(
          'div',
          { class: 'empty-actions' },
          hasSearch
            ? el('button', {
                type: 'button',
                class: 'btn-secondary btn-sm',
                text: '清除搜索',
                onClick: () => {
                  state.brief.q = '';
                  $('brief-search-input').value = '';
                  $('brief-search-clear').hidden = true;
                  loadBrief();
                },
              })
            : isCompletedTab
              ? el('button', {
                  type: 'button',
                  class: 'btn-secondary btn-sm',
                  text: '返回待处理',
                  onClick: () => {
                    state.brief.status = 'pending';
                    loadBrief();
                  },
                })
              : null,
          !isCompletedTab
            ? el('button', {
                type: 'button',
                class: 'btn-primary btn-sm',
                text: '查看来源连接与同步',
                onClick: () => openGovernancePage('connections', $('account-trigger')),
              })
            : null,
        ),
      ),
    );
    return;
  }

  const orderedItems = groups && groups.length > 0 && state.brief.sort !== 'priority' && state.brief.sort !== 'recent'
    ? groups.flatMap((group) => group.items || [])
    : items;
  const listFrag = document.createDocumentFragment();
  for (const item of orderedItems) {
    listFrag.appendChild(renderBriefCard(item));
  }
  list.appendChild(listFrag);

  if (state.brief.scrollTop > 0) {
    list.scrollTop = state.brief.scrollTop;
    window.scrollTo({ top: state.brief.scrollTop, behavior: 'instant' });
  }
  if (restoreFocusId) {
    const targetCard = list.querySelector(`.brief-item[data-work-item-id="${CSS.escape(restoreFocusId)}"]`);
    targetCard?.focus({ preventScroll: true });
  }
}

async function loadCatalog({ force = false } = {}) {
  if (state.catalog.loaded && !force) return state.catalog;
  try {
    const [projRes, orgRes] = await Promise.all([
      apiFetch('/api/v1/projects').catch(() => ({ projects: [] })),
      apiFetch('/api/v1/organizations').catch(() => ({ organizations: [] })),
    ]);
    state.catalog.projects = projRes.projects || [];
    state.catalog.organizations = orgRes.organizations || [];
    state.catalog.loaded = true;
  } catch {
    // Non-blocking catalog refresh
  }
  return state.catalog;
}

// ── Screen 2: Relationships View ──────────────────────────────────────────────
async function loadPeople({ preserveSelected = true } = {}) {
  state.relationships.loading = true;
  try {
    const [res] = await Promise.all([
      apiFetch('/api/v1/people'),
      loadCatalog({ force: true }),
    ]);
    const people = res.people || [];
    state.relationships.people = people;
    state.relationships.loaded = true;
    $('nav-people-count').textContent = String(people.length);
    $('contact-list-count').textContent = String(people.length);

    if (!preserveSelected || !people.some((p) => p.id === state.relationships.selectedPersonId)) {
      const sorted = sortContactsList(people, state.relationships.sort);
      state.relationships.selectedPersonId = sorted[0]?.id || null;
    }

    renderContactList();
    if (state.relationships.selectedPersonId) {
      await loadPersonDetail(state.relationships.selectedPersonId);
    } else {
      renderEmptyPersonDetail({
        onAddSource: () => openFirstConnection('mail'),
        onSwitchDemo: () => void switchWorkspaceMode('demo'),
      });
    }
  } catch (err) {
    if (err.status === 401) return;
    showToast(`加载联系人失败: ${err.message}`, { error: true });
  } finally {
    state.relationships.loading = false;
  }
}

function renderContactList() {
  return renderContactListModule({
    apiFetch,
    onSelectPerson: loadPersonDetail,
    onRefresh: () => Promise.all([loadPeople({ preserveSelected: true }), loadBrief()]),
  });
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
    renderContactRecord(result, {
      apiFetch,
      onReloadRecord: (id) => openContactRecord(id, { pushHistory: false }),
      onSelectPerson: (peerId) => openContactRecord(peerId, { pushHistory: true }),
      onRefreshWorkspace: () => Promise.all([loadPeople({ preserveSelected: true }), loadBrief()]),
    });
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
  return renderPersonDetailModule(data, {
    apiFetch,
    openContactRecord,
    switchScreen,
    loadBrief,
    loadPeople,
    loadCatalog,
    renderContactListFn: renderContactList,
    loadPersonDetail,
    openWorkItemEvidence,
    openCalendarModal,
  });
}

// ── Screen 3: Evidence & Drafts View ──────────────────────────────────────────
let evidenceRequestSeq = 0;

async function openWorkItemEvidence(workItemId, returnTo = 'brief', { pushHistory = true } = {}) {
  const reqSeq = ++evidenceRequestSeq;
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
    const [res] = await Promise.all([
      apiFetch(`/api/v1/work-items/${encodeURIComponent(workItemId)}`),
      loadCatalog({ force: true }),
      state.relationships.loaded ? Promise.resolve() : apiFetch('/api/v1/people').then((peopleRes) => {
        state.relationships.people = peopleRes.people || [];
        state.relationships.loaded = true;
      }).catch(() => {}),
    ]);
    if (reqSeq !== evidenceRequestSeq || state.activeScreen !== 'evidence') return;
    state.evidence.item = res.item;
    updateNavigationChrome();
    renderEvidenceView();
  } catch (err) {
    if (err.status === 401 || reqSeq !== evidenceRequestSeq || state.activeScreen !== 'evidence') return;
    clearNode($('trace-conclusion'));
    clearNode($('trace-sources-body'));
    if (err.status === 404) {
      // Remove stale ?workItem=... from URL so refreshing won't get stuck on a dead link
      state.evidence.workItemId = null;
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete('workItem');
      window.history.replaceState({}, '', cleanUrl);

      const actions = [
        el('button', {
          type: 'button',
          class: 'btn-primary btn-sm',
          text: '返回简报',
          onClick: () => {
            switchScreen('brief', { pushHistory: false });
            updateBrowserUrl(true);
            void loadBrief();
          },
        }),
      ];
      if (!state.sampleData && state.demoPreviewAvailable) {
        actions.push(
          el('button', {
            type: 'button',
            class: 'btn-secondary btn-sm',
            text: '查看样例模式',
            onClick: () => {
              void switchWorkspaceMode('demo');
            },
          }),
        );
      }
      $('trace-conclusion').appendChild(
        el(
          'div',
          { class: 'empty-state', role: 'status' },
          el('h3', { text: '未找到该事项' }),
          el('p', {
            class: 'gov-meta',
            text: state.sampleData
              ? '这条链接对应的样例事项已过期（服务重启后会重新生成样例 ID），请返回简报列表重新点开。'
              : '该事项在当前真实工作区中不存在，可能是先前样例会话遗留的链接，或已被清理。',
          }),
          el('div', { class: 'decision-bar' }, ...actions),
        ),
      );
      showToast('未找到该事项，已清除失效链接参数');
      return;
    }
    $('trace-conclusion').appendChild(
      el('div', { class: 'inline-alert inline-alert-error', text: `加载判断依据失败: ${err.message}` }),
    );
    showToast(`加载判断依据失败: ${err.message}`, { error: true });
  }
}

function renderEvidenceView() {
  return renderEvidenceViewModule({ apiFetch, openWorkItemEvidence, loadBrief, loadCatalog, openDraftDrawer });
}

// ── Draft Drawer ──────────────────────────────────────────────────────────────
function buildSuggestedDraft(item) {
  const cand = item.candidate || {};
  const person = item.person_name || cand.person || '您好';
  const subject = item.project_name || cand.project || displayWorkItemTitle(item.title);
  return [
    `Hi ${person}，`,
    '',
    `关于「${subject}」的跟进沟通已收到。`,
    '相关细节我们正在整理确认，核对完成后会第一时间向您反馈具体进展与安排。',
    '',
    '如有需要补充或调整的地方，请随时告诉我。',
  ].join('\n');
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
    for (const draftLabel of document.querySelectorAll('.watch-source-draft span')) {
      draftLabel.textContent = item.draft?.content ? '编辑回复草稿' : 'AI 生成回复';
    }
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
    const isSearching = Boolean(state.brief.q.trim());
    const pending = state.brief.data?.counts?.pending;
    if (!isSearching) {
      $('brief-run-title').textContent = Number.isFinite(pending) ? `${pending} 项待处理` : '今日决策简报';
    }
    $('brief-run-label').textContent = [
      latest.dateKey, briefGenerationLabel(latest),
      briefCoverageLabel(latest.coverage), BRIEF_DELIVERY_LABELS[latest.delivery.status],
    ].join(' · ');
  }
}

const SCOPE_KEY_LABELS = {
  external_chats: '外部群聊',
  project_groups: '项目群聊',
  public_feeds: '公开信源',
  INBOX: '收件箱',
  Inbox: '收件箱',
  Sent: '已发送',
  SentItems: '已发送',
  SENT: '已发送',
};

function formatScopeKeyLabel(scopeKey) {
  const raw = String(scopeKey || '').trim();
  return SCOPE_KEY_LABELS[raw] || raw;
}

function formatBriefRuleLabel(ruleId) {
  const raw = String(ruleId || '').trim();
  if (!raw) return '定时简报';
  if (/morning|daily/i.test(raw)) return '每日早报';
  if (/evening|wrap/i.test(raw)) return '每日晚报';
  if (/weekly/i.test(raw)) return '每周简报';
  return /^nrule_/i.test(raw) ? '定时简报' : raw;
}

function formatGapReason(reason) {
  return String(reason || '')
    .replace(/\s*\((?:partial|gap|pending|revoked|error)\)/gi, '')
    .trim();
}

function renderDailyBriefRuns(body) {
  const frag = document.createDocumentFragment();
  frag.appendChild(el('h3', { class: 'gov-section-title', text: '定时简报记录' }));
  if (state.governance.briefRunsUnavailable) {
    frag.appendChild(el('p', { class: 'gov-meta', text: '简报记录读取失败。' }));
  } else if (state.governance.briefRuns.length === 0) {
    frag.appendChild(el('p', { class: 'gov-meta', text: '暂无定时简报记录。' }));
  }

  const connectionById = new Map(state.governance.connections.map((item) => [item.id, item]));
  for (const run of state.governance.briefRuns) {
    const reason = BRIEF_DELIVERY_REASONS[run.delivery.reason];
    const gaps = run.coverage?.gaps || [];
    frag.appendChild(el('div', { class: 'gov-card brief-run-card' },
      el('div', { class: 'gov-card-head' },
        el('h4', { text: `${run.dateKey} · ${formatBriefRuleLabel(run.ruleId)}`, title: run.ruleId || undefined }),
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
              const connection = connectionById.get(gap.connectionId);
              return el('li', { text: [
                connection?.sourceLabel || connection?.displayName || CHANNEL_LABELS[gap.channel] || '来源',
                formatGapReason(gap.reason),
                gap.lastSyncedAt ? '上次同步 ' + formatLocalTime(gap.lastSyncedAt) : null,
              ].filter(Boolean).join(' · ') });
            }),
          ) : null,
        ),
        el('li', {}, el('strong', { text: '消息投递' }), el('span', {
          text: [
            BRIEF_DELIVERY_LABELS[run.delivery.status], reason,
            run.delivery.attempts ? '尝试 ' + run.delivery.attempts + ' 次' : null,
            run.delivery.updatedAt ? formatLocalTime(run.delivery.updatedAt) : null,
          ].filter(Boolean).join(' · '),
        })),
      ),
    ));
  }
  body.appendChild(frag);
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

async function refreshGovernanceData({ full = true } = {}) {
  try {
    const requests = [
      apiFetch('/api/v1/connections'),
      refreshBriefRuns(),
    ];
    if (full) {
      requests.push(
        apiFetch('/api/v1/identity-suggestions'),
        apiFetch('/api/v1/notifications?limit=30'),
        apiFetch('/api/v1/notification-rules').catch(() => ({ rules: [] })),
      );
    }
    const [connRes, , sugRes, notifRes, rulesRes] = await Promise.all(requests);
    state.governance.connections = connRes.connections || [];
    if (connRes.syncSettings) {
      state.governance.syncSettings = connRes.syncSettings;
    }
    state.connectionCount = state.governance.connections.length;
    if (full) {
      state.governance.suggestions = sugRes?.suggestions || [];
      state.governance.pendingSuggestionCount = state.governance.suggestions.length;
      state.governance.notifications = notifRes?.notifications || [];
      state.governance.notificationRules = rulesRes?.rules || [];
      state.governance.loaded = true;
    }

    const syncTimes = state.governance.connections
      .map((c) => c.lastSyncedAt)
      .filter(Boolean)
      .sort();
    state.lastSyncAt = syncTimes.at(-1) || null;

    updateSyncDisplay();
    if (state.activeScreen === 'brief') renderBrief();
    if (state.activeScreen === 'governance') renderGovernanceBody();
    renderWorkspaceStatusBanners();
  } catch (err) {
    if (err.status === 401) return;
  }
}

async function refreshModelSettings() {
  try {
    const res = await apiFetch('/api/v1/model/settings');
    state.governance.modelData = res;
    if (res?.primary?.provider) {
      state.modelProvider = String(res.primary.provider);
      state.modelIsMock = state.modelProvider === 'mock';
      renderWorkspaceStatusBanners();
    }
    if (state.activeScreen === 'governance' && state.governance.tab === 'model') {
      renderGovernanceBody();
    }
  } catch (err) {
    if (err.status !== 401) {
      showToast(`加载模型配置失败: ${err.message}`, { error: true });
    }
  }
}

async function refreshMcpSetup() {
  try {
    const res = await apiFetch('/api/v1/mcp/setup');
    state.governance.mcpData = res;
    if (state.activeScreen === 'governance' && state.governance.tab === 'mcp') {
      renderGovernanceBody();
    }
  } catch (err) {
    if (err.status !== 401) {
      showToast(`加载 MCP 配置失败: ${err.message}`, { error: true });
    }
  }
}

async function refreshAuditEvents(category = state.governance.auditCategory || 'all') {
  try {
    const res = await apiFetch(`/api/v1/audit/events?category=${encodeURIComponent(category)}&limit=60`);
    state.governance.auditData = res;
    if (state.activeScreen === 'governance' && state.governance.tab === 'audit') {
      renderGovernanceBody();
    }
  } catch (err) {
    if (err.status !== 401) {
      showToast(`加载安全记录失败: ${err.message}`, { error: true });
    }
  }
}

function openGovernancePage(tab = 'connections', triggerEl = null, { pushHistory = true, skipRefresh = false } = {}) {
  if (state.activeScreen === 'brief' || state.activeScreen === 'relationships') {
    state.governance.returnTo = state.activeScreen;
  }
  if (tab !== 'connections' && !$('mail-connection-form-panel').hidden) {
    setMailForm(false);
  }
  state.governance.tab = tab;
  state.governance.triggerEl = triggerEl || document.activeElement;
  switchScreen('governance', { pushHistory });
  renderGovernanceBody();
  if (tab === 'model') {
    void refreshModelSettings();
  } else if (tab === 'mcp') {
    void refreshMcpSetup();
  } else if (tab === 'audit') {
    void refreshAuditEvents();
  } else if (!skipRefresh && (!state.governance.loaded || tab === 'notifications' || tab === 'connections' || tab === 'identity')) {
    void refreshGovernanceData({ full: true });
  }
  requestAnimationFrame(() => {
    if ($('mail-connection-form-panel').hidden) {
      document.querySelector(`[data-gov-tab="${tab}"]`)?.focus({ preventScroll: true });
    }
  });
}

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
  history_gap: '同步记录已过期，历史消息可能不全', messages_unavailable: '部分邮件无法读取',
  unparsed_attachments: '部分附件未解析',
};

function setMailForm(open, tab = 'mail') {
  setSourceFormOpen(open, tab);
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
    button.disabled = Boolean(state.sampleData);
    button.textContent = '立即同步';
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

  const attentionSummaries = [];
  for (const scope of mail.scopes) {
    const scopeName = formatScopeKeyLabel(scope.key);
    for (const issue of scope.issues || []) {
      const text = issue === 'unparsed_attachments'
        ? `${scopeName}有 ${scope.unparsedMessages || 1} 封邮件附件未解析`
        : MAIL_ISSUES[issue] ? `${scopeName}：${MAIL_ISSUES[issue]}` : null;
      if (text && !attentionSummaries.includes(text)) attentionSummaries.push(text);
    }
  }

  const isDemo = Boolean(state.sampleData);
  const manage = createConnectionManageControls(conn, { apiFetch, refreshGovernanceData });
  return el('article', { class: `source-card mail-source${health.tone === 'tone-green' ? '' : ' has-attention'}` },
    el('div', { class: 'source-card-head' },
      el('div', { class: 'source-identity' },
        el('span', { class: 'source-mark', 'aria-hidden': 'true', text: MAIL_DRIVER_MARKS[mail.driver] }),
        el('div', { class: 'source-title' },
          el('h4', { text: conn.sourceLabel || conn.displayName }),
          el('p', { text: MAIL_PRESET_LABELS[conn.scope?.mailPreset] || MAIL_PRESETS[mail.driver]?.label || mail.driver }),
        ),
      ),
      el('span', { class: `status-badge ${health.tone}`, text: health.label }),
    ),
    el('div', { class: 'source-facts' },
      el('span', { text: `${mail.scopes.length} 个${scopeLabel} · ${completeScopes} 完整` }),
      el('span', { text: `已入库 ${conn.sourceCount || 0} 条` }),
    ),
    attentionSummaries.length
      ? el('p', { class: 'source-gap-note', text: `需检查：${attentionSummaries.join('；')}` })
      : null,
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
            el('strong', { text: formatScopeKeyLabel(scope.key), title: scope.key }),
            el('span', { class: `scope-state ${meta.tone}` }, el('i'), el('span', { text: meta.label })),
          ),
          issues.length ? el('p', { class: 'scope-issue', text: issues.join(' · ') }) : null,
        );
      })),
    ),
    renderConnectionScheduleBar(conn, { apiFetch, refreshGovernanceData }),
    manage.editPanel,
    el('div', { class: 'source-card-footer' },
      el('span', { class: 'source-timestamp', text: sourceTimestamp }),
      el('div', { class: 'source-actions' },
        ...manage.buttons,
        el('button', {
          type: 'button',
          class: 'btn-ghost btn-sm',
          text: '检查连接',
          disabled: isDemo || mail.syncStatus === 'revoked',
          onClick: async () => {
            if (isDemo) return;
            try {
              const res = await apiFetch(`/api/v1/connections/${encodeURIComponent(conn.id)}/probe`, {
                method: 'POST',
                body: JSON.stringify({}),
              });
              const probeLabels = { active: '连接正常', paused: '已暂停', revoked: '授权已失效', error: '连接异常' };
              const statusText = probeLabels[res.connectionStatus] || res.connectionStatus || '已完成';
              showToast(`检查完成（${conn.sourceLabel || conn.displayName}）：${statusText}`);
            } catch (err) {
              if (err.status !== 401) showToast(`检查失败：${err.message}`, { error: true });
            }
            await refreshGovernanceData();
          },
        }),
        el('button', { type: 'button', class: 'btn-secondary btn-sm', text: '立即同步',
        disabled: isDemo || ['syncing', 'revoked', 'paused', 'credential_missing'].includes(mail.syncStatus),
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

  if (state.governance.tab === 'model') {
    renderModelSettingsView(body, { state, apiFetch, refreshModelSettings });
    return;
  }

  if (state.governance.tab === 'mcp') {
    renderMcpSetupView(body, { state, apiFetch });
    return;
  }

  if (state.governance.tab === 'audit') {
    renderAuditTrailView(body, { state, refreshAuditEvents });
    return;
  }

  if (state.governance.tab === 'connections') {
    const conns = state.governance.connections;
    const mailConnections = conns.filter((conn) => conn.mail);
    const otherConnections = conns.filter((conn) => !conn.mail);
    const statusOf = (conn) => conn.mail?.coverageStatus || conn.coverageStatus;
    const attentionCount = conns.filter((conn) =>
      ['gap', 'partial'].includes(statusOf(conn)) || ['revoked', 'error'].includes(conn.status)).length;
    const healthyCount = conns.length - attentionCount;

    const healthDotClass = conns.length === 0
      ? 'is-idle'
      : attentionCount > 0
        ? 'is-warn'
        : 'is-ok';

    body.appendChild(
      el('section', { class: 'sources-hero-bar' },
        el('div', { class: 'sources-hero-top' },
          el('div', { class: 'sources-hero-status' },
            el('span', { class: `sources-health-dot ${healthDotClass}`, 'aria-hidden': 'true' }),
            el('div', { class: 'sources-hero-copy' },
              el('strong', {
                text: conns.length === 0
                  ? '尚未接入信息来源'
                  : attentionCount
                    ? `${conns.length} 个来源中 ${attentionCount} 项需要检查`
                    : `已连接 ${conns.length} 个来源，全部同步正常`,
              }),
              el('p', {
                text: conns.length === 0
                  ? '所有凭证均仅加密保存在本机，随时可编辑、暂停或撤权。'
                  : [
                      `${healthyCount}/${conns.length} 正常`,
                      state.lastSyncAt ? `最近同步 ${formatLocalTime(state.lastSyncAt)}` : '待首次同步',
                    ].join(' · '),
              }),
            ),
          ),
          el('div', { class: 'source-overview-actions' },
            el('button', {
              type: 'button', class: 'btn-ghost btn-sm icon-label',
              onClick: () => refreshGovernanceData(),
            }, svgIcon('i-refresh', 14, 14), el('span', { text: '刷新状态' })),
            conns.length > 0 ? el('button', {
              type: 'button', id: 'source-sync-all-btn', class: 'btn-secondary btn-sm',
              disabled: Boolean(state.sampleData) || state.syncStatus === 'syncing', onClick: syncAllSources,
            }, el('span', { text: state.syncStatus === 'syncing' ? '同步中…' : '同步全部' })) : null,
          ),
        ),
        conns.length > 0 ? renderGlobalSyncScheduleCard({ apiFetch, refreshGovernanceData }) : null,
      ),
    );

    if (conns.length === 0) {
      body.appendChild(
        el('section', { class: 'source-guided-flow', 'aria-label': '接入信息来源' },
          el('div', { class: 'source-guided-steps' },
            el('div', { class: 'source-guided-step' },
              el('span', { class: 'source-guided-num', text: '1' }),
              el('div', {},
                el('strong', { text: '连接来源' }),
                el('p', { text: '选一个渠道，填好凭证（仅存本机）。' }),
              ),
            ),
            el('div', { class: 'source-guided-step' },
              el('span', { class: 'source-guided-num', text: '2' }),
              el('div', {},
                el('strong', { text: '首次同步' }),
                el('p', { text: '点「立即同步」确认消息能正常读取。' }),
              ),
            ),
            el('div', { class: 'source-guided-step' },
              el('span', { class: 'source-guided-num', text: '3' }),
              el('div', {},
                el('strong', { text: '设置频率' }),
                el('p', { text: '按需调整同步频率或暂停。' }),
              ),
            ),
          ),
          el('div', { class: 'gateway-list', role: 'group', 'aria-label': '选择接入渠道' },
            el('button', {
              type: 'button', class: 'gateway-row', id: 'mail-add-btn',
              onClick: () => setMailForm(true, 'mail'),
            },
            el('span', { class: 'source-catalog-badge tone-blue', 'aria-hidden': 'true', text: 'MAIL' }),
            el('span', { class: 'gateway-copy' },
              el('strong', { text: '工作邮箱' }),
              el('small', { text: '腾讯企业邮 · M365 · Gmail · IMAP，只读不改未读' }),
            ),
            el('span', { class: 'gateway-action' }, el('span', { text: '添加邮箱' }), svgIcon('i-chevron', 14, 14)),
            ),
            el('button', {
              type: 'button', class: 'gateway-row', id: 'feishu-add-btn',
              onClick: () => setMailForm(true, 'feishu'),
            },
            el('span', { class: 'source-catalog-badge tone-green', 'aria-hidden': 'true', text: '飞书' }),
            el('span', { class: 'gateway-copy' },
              el('strong', { text: '飞书群聊' }),
              el('small', { text: '支持长连接实时接收，免公网域名' }),
            ),
            el('span', { class: 'gateway-action' }, el('span', { text: '连接飞书' }), svgIcon('i-chevron', 14, 14)),
            ),
            el('button', {
              type: 'button', class: 'gateway-row', id: 'dingtalk-add-btn',
              onClick: () => setMailForm(true, 'dingtalk'),
            },
            el('span', { class: 'source-catalog-badge tone-blue', 'aria-hidden': 'true', text: '钉钉' }),
            el('span', { class: 'gateway-copy' },
              el('strong', { text: '钉钉群聊' }),
              el('small', { text: 'Stream 长连接内网直连，免公网域名' }),
            ),
            el('span', { class: 'gateway-action' }, el('span', { text: '连接钉钉' }), svgIcon('i-chevron', 14, 14)),
            ),
            el('button', {
              type: 'button', class: 'gateway-row', id: 'wecom-add-btn',
              onClick: () => setMailForm(true, 'wecom'),
            },
            el('span', { class: 'source-catalog-badge tone-gold', 'aria-hidden': 'true', text: '企微' }),
            el('span', { class: 'gateway-copy' },
              el('strong', { text: '企业微信' }),
              el('small', { text: '通过本地会话存档同步外部群' }),
            ),
            el('span', { class: 'gateway-action' }, el('span', { text: '连接企业微信' }), svgIcon('i-chevron', 14, 14)),
            ),
            el('button', {
              type: 'button', class: 'gateway-row', id: 'webhook-add-btn',
              onClick: () => setMailForm(true, 'webhook'),
            },
            el('span', { class: 'source-catalog-badge tone-neutral', 'aria-hidden': 'true', text: 'HOOK' }),
            el('span', { class: 'gateway-copy' },
              el('strong', { text: 'Webhook 推送' }),
              el('small', { text: '接收外部脚本、告警或 Agent 推送' }),
            ),
            el('span', { class: 'gateway-action' }, el('span', { text: '添加 Webhook' }), svgIcon('i-chevron', 14, 14)),
            ),
          ),
        ),
      );
      return;
    }

    const isDemo = Boolean(state.sampleData);
    if (isDemo) {
      body.appendChild(
        el('p', {
          class: 'source-demo-readonly-note',
          text: '样例模式仅演示，切回真实工作区后可新增、编辑、同步、撤权或删除来源。',
        }),
      );
    }
    body.appendChild(el('div', { class: 'source-section-head' },
      el('div', {},
        el('h3', { text: `已接入来源（${conns.length}）` }),
        el('p', { text: isDemo ? '展示演示来源状态与覆盖缺口' : '可单独调整同步频率、编辑或停用' }),
      ),
      el('div', { class: 'source-section-actions' },
        el('button', { type: 'button', class: 'btn-primary btn-sm', id: 'mail-add-btn', text: '添加邮箱', disabled: isDemo, onClick: () => setMailForm(true, 'mail') }),
        el('button', { type: 'button', class: 'btn-secondary btn-sm', id: 'feishu-add-btn', text: '连接飞书', disabled: isDemo, onClick: () => setMailForm(true, 'feishu') }),
        el('button', { type: 'button', class: 'btn-secondary btn-sm', id: 'dingtalk-add-btn', text: '连接钉钉', disabled: isDemo, onClick: () => setMailForm(true, 'dingtalk') }),
        el('button', { type: 'button', class: 'btn-secondary btn-sm', id: 'wecom-add-btn', text: '连接企微', disabled: isDemo, onClick: () => setMailForm(true, 'wecom') }),
        el('button', { type: 'button', class: 'btn-secondary btn-sm', id: 'webhook-add-btn', text: '添加 Webhook', disabled: isDemo, onClick: () => setMailForm(true, 'webhook') }),
      ),
    ));

    const cardsGrid = el('div', { class: 'source-cards-grid' });
    for (const conn of mailConnections) cardsGrid.appendChild(renderMailConnection(conn));
    for (const conn of otherConnections) {
      if (conn.channel === 'webhook') {
        cardsGrid.appendChild(
          renderWebhookConnectionCard(conn, { apiFetch, refreshGovernanceData, formatLocalTime }),
        );
        continue;
      }
      const manage = createConnectionManageControls(conn, { apiFetch, refreshGovernanceData });
      const cov = COVERAGE_META[conn.coverageStatus] || { label: conn.coverageStatus, tone: 'tone-neutral' };
      const isRevoked = conn.status === 'revoked';
      const channelLabel = CHANNEL_LABELS[conn.channel] || conn.channel;
      const scopes = conn.cursors || [];
      const configuredScopeCount = Array.isArray(conn.scope?.chatIds)
        ? conn.scope.chatIds.length
        : Array.isArray(conn.scope?.conversationIds)
          ? conn.scope.conversationIds.length
          : Array.isArray(conn.scope?.approvedRooms)
            ? conn.scope.approvedRooms.length
            : 0;
      const realtimeLabel = conn.realtime?.supported
        ? conn.realtime.state === 'connected'
          ? '长连接实时监听中'
          : conn.realtime.state === 'reconnecting'
            ? '长连接重连中'
            : conn.realtime.state === 'error'
              ? '长连接异常'
              : conn.realtime.enabled
                ? '长连接模式'
                : '仅定时拉取'
        : null;
      const scopeSummaryText = scopes.length > 0
        ? `${channelLabel}${realtimeLabel ? ` · ${realtimeLabel}` : ''} · ${scopes.length} 个同步范围`
        : configuredScopeCount > 0
          ? `${channelLabel}${realtimeLabel ? ` · ${realtimeLabel}` : ''} · 已配置 ${configuredScopeCount} 个会话`
          : `${channelLabel}${realtimeLabel ? ` · ${realtimeLabel}` : ''} · 待首次同步`;
      const incompleteScopes = scopes.filter((scope) => scope.coverageStatus !== 'complete');
      cardsGrid.appendChild(
        el('article', { class: `source-card source-card-compact${isRevoked || ['gap', 'partial'].includes(conn.coverageStatus) ? ' has-attention' : ''}` },
          el('div', { class: 'source-card-head' },
            el('div', { class: 'source-identity' },
              el('span', { class: 'source-mark', 'aria-hidden': 'true', text: channelLabel.slice(0, 1) }),
              el('div', { class: 'source-title' },
                el('h4', { text: conn.sourceLabel || conn.displayName }),
                el('p', { text: scopeSummaryText }),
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
            ? el('p', {
                class: 'source-gap-note',
                text: `需检查：${incompleteScopes.map((scope) => {
                  const statusLabel = COVERAGE_META[scope.coverageStatus]?.label || scope.coverageStatus || '待同步';
                  return `${formatScopeKeyLabel(scope.scopeKey)}（${statusLabel}）`;
                }).join('、')}`,
                title: incompleteScopes.map((scope) => scope.scopeKey).join(', '),
              })
            : null,
          renderConnectionScheduleBar(conn, { apiFetch, refreshGovernanceData }),
          manage.editPanel,
          el('div', { class: 'source-card-footer' },
            el('span', { class: 'source-timestamp', text: `${channelLabel}连接` }),
            el('div', { class: 'source-actions' },
              ...manage.buttons,
              el('button', {
                type: 'button',
                class: 'btn-ghost btn-sm',
                text: '检查连接',
                disabled: isDemo || isRevoked,
                onClick: async () => {
                  if (isDemo) return;
                  try {
                    const res = await apiFetch(`/api/v1/connections/${encodeURIComponent(conn.id)}/probe`, {
                      method: 'POST',
                      body: JSON.stringify({}),
                    });
                    const probeLabels = { active: '连接正常', paused: '已暂停', revoked: '授权已失效', error: '连接异常' };
                    const statusText = probeLabels[res.connectionStatus] || res.connectionStatus || '已完成';
                    showToast(`检查完成（${conn.sourceLabel || conn.displayName}）：${statusText}`);
                  } catch (err) {
                    showToast(`检查失败: ${err.message}`, { error: true });
                  }
                  await refreshGovernanceData();
                },
              }),
              el('button', {
                type: 'button',
                class: 'btn-secondary btn-sm',
                text: '立即同步',
                disabled: isDemo || isRevoked,
                onClick: (event) => syncSource(conn, event.currentTarget),
              }),
            ),
          ),
        ),
      );
    }
    body.appendChild(cardsGrid);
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
          text: '刷新合并建议',
          onClick: async () => {
            try {
              await apiFetch('/api/v1/identity-suggestions/recompute', { method: 'POST', body: JSON.stringify({}) });
              await refreshGovernanceData();
              const count = (state.governance.suggestions || []).length;
              showToast(count > 0 ? `已刷新，共有 ${count} 条待确认合并建议` : '已检查，暂无新的联系人合并建议');
            } catch (err) {
              showToast(`重算失败: ${err.message}`, { error: true });
            }
          },
        }),
      ),
    );

    const suggestions = state.governance.suggestions;
    if (suggestions.length === 0) {
      body.appendChild(el('p', { class: 'gov-meta', text: '暂无待确认的联系人合并。同一人同时出现在邮箱、飞书或企微时，这里会提醒你合并时间线。' }));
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
            text: `来源渠道：${CHANNEL_LABELS[sug.channel] || sug.channel}${sug.native_id && sug.native_id.includes('@') ? ` · ${sug.native_id}` : ''}`,
            title: sug.native_id ? `账号标识：${sug.native_id}` : undefined,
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

  // Daily briefs settings + history + individual reminders
  const rules = state.governance.notificationRules || [];
  const existingRule = rules[0] || null;
  const enabledInput = el('input', {
    type: 'checkbox',
    id: 'brief-rule-enabled',
    checked: Boolean(existingRule?.enabled),
    disabled: state.sampleData,
  });
  const timeInput = el('input', {
    type: 'time',
    id: 'brief-rule-time',
    value: existingRule?.dailyBriefTime || '09:00',
    disabled: state.sampleData,
  });
  const workdaysInput = el('input', {
    type: 'checkbox',
    id: 'brief-rule-workdays',
    checked: existingRule ? Boolean(existingRule.workdaysOnly) : true,
    disabled: state.sampleData,
  });
  const quietStartInput = el('input', {
    type: 'time',
    id: 'brief-rule-quiet-start',
    value: existingRule?.quietHoursStart || '22:00',
    disabled: state.sampleData,
  });
  const quietEndInput = el('input', {
    type: 'time',
    id: 'brief-rule-quiet-end',
    value: existingRule?.quietHoursEnd || '08:00',
    disabled: state.sampleData,
  });
  const recipientInput = el('input', {
    type: 'text',
    id: 'brief-rule-recipient',
    value: existingRule?.recipientOpenId && existingRule.recipientOpenId !== 'local-web-desk'
      ? existingRule.recipientOpenId
      : '',
    placeholder: '可选：填写飞书 Open ID（ou_...）或钉钉 User ID，留空仅在工作台生成',
    disabled: state.sampleData,
  });
  const saveRuleBtn = el('button', {
    type: 'submit',
    class: 'btn-primary btn-sm',
    id: 'brief-rule-save-btn',
    text: '保存简报时间设置',
    disabled: state.sampleData,
  });
  body.appendChild(
    el('form', {
      class: 'gov-card brief-rule-card',
      onSubmit: async (event) => {
        event.preventDefault();
        if (state.sampleData) return;
        saveRuleBtn.disabled = true;
        try {
          const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
          const recipientOpenId = recipientInput.value.trim() || 'local-web-desk';
          const payload = {
            id: existingRule?.id || 'daily_morning_brief',
            enabled: Boolean(enabledInput.checked),
            recipientOpenId,
            timezone: existingRule?.timezone || tz,
            dailyBriefTime: timeInput.value || '09:00',
            workdaysOnly: Boolean(workdaysInput.checked),
            quietHoursStart: quietStartInput.value || null,
            quietHoursEnd: quietEndInput.value || null,
          };
          const res = await apiFetch('/api/v1/notification-rules', {
            method: 'PUT',
            body: JSON.stringify(payload),
          });
          if (Array.isArray(res.rules)) state.governance.notificationRules = res.rules;
          showToast(
            payload.enabled
              ? `已保存每日简报设置（${payload.dailyBriefTime}${payload.workdaysOnly ? ' · 仅工作日' : ' · 每天'}）`
              : '已暂停定时简报生成',
          );
          await refreshGovernanceData();
        } catch (err) {
          if (err.status !== 401) showToast(`保存定时简报失败：${err.message}`, { error: true });
        } finally {
          saveRuleBtn.disabled = false;
        }
      },
    },
    el('div', { class: 'gov-card-head' },
      el('h3', { text: '每日简报时间' }),
      el('span', {
        class: `status-badge ${existingRule ? (existingRule.enabled ? 'tone-green' : 'tone-neutral') : 'tone-neutral'}`,
        text: existingRule ? (existingRule.enabled ? `已开启 · ${existingRule.dailyBriefTime || '09:00'}` : '已关闭') : '未开启',
      }),
    ),
    el('p', {
      class: 'gov-meta',
      text: state.sampleData
        ? '样例模式仅演示，切回真实工作区后可自定义时间。'
        : '按设定时间自动生成简报；填写接收人 ID 可同步私信推送（飞书 / 钉钉）。',
    }),
    el('div', { class: 'brief-rule-grid' },
      el('label', { class: 'sync-toggle-label' }, enabledInput, el('span', { text: '开启每日定时简报' })),
      el('label', { class: 'sync-toggle-label' }, workdaysInput, el('span', { text: '仅工作日（周一至周五）' })),
      el('label', {}, el('span', { text: '每日生成时间' }), timeInput),
      el('label', {}, el('span', { text: '免打扰开始' }), quietStartInput),
      el('label', {}, el('span', { text: '免打扰结束' }), quietEndInput),
      el('label', { class: 'brief-rule-wide' }, el('span', { text: '私信接收人 ID（飞书 Open ID / 钉钉 User ID，可选）' }), recipientInput),
    ),
    el('div', { class: 'gov-actions' }, saveRuleBtn),
    ),
  );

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
          text: `${n.channel ? `${CHANNEL_LABELS[n.channel] || n.channel}私信` : '消息投递'} · 尝试 ${n.attempts} 次 · ${formatLocalTime(n.updatedAt)}`,
          title: `接收人 ID: ${n.recipientOpenId} · uuid: ${n.platformUuid}`,
        }),
        n.lastError ? el('div', { class: 'gov-meta', style: 'color: var(--error);', text: `原因: ${n.lastError}` }) : null,
        n.status === 'unknown' || n.status === 'failed'
          ? el(
              'div',
              { class: 'gov-actions' },
              el('button', {
                type: 'button',
                class: 'btn-secondary btn-sm',
                text: '重新发送',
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
                    const retryLabel = statusMap[res.status]?.label || res.status;
                    showToast(`重试结果：${retryLabel}`, { error: res.status === 'failed' });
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
  const cleanTitle = displayWorkItemTitle(workItem?.title || '');
  const personName = String(person?.display_name || '').trim();
  let defaultTitle = '跟进重要事项';
  if (cleanTitle && personName) {
    defaultTitle = cleanTitle.includes(personName) ? cleanTitle : `跟进 ${personName} · ${cleanTitle}`;
  } else if (cleanTitle) {
    defaultTitle = cleanTitle;
  } else if (personName) {
    defaultTitle = `跟进 ${personName}`;
  }
  $('calendar-title-input').value = defaultTitle;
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
  renderWorkspaceStatusBanners();
  if (pushHistory) updateBrowserUrl(false);
}

// ── Bootstrap & Event Listeners ───────────────────────────────────────────────
async function loadAuthenticatedWorkspace(initialBriefData = null) {
  hideAuthGate();
  const params = new URLSearchParams(window.location.search);
  const viewParam = params.get('view');
  const needsPeopleImmediately = !state.pendingDeepWorkItemId && (viewParam === 'relationships' || (viewParam === 'contact' && params.get('person')));
  const needsFullGovImmediately = !state.pendingDeepWorkItemId && ['sources', 'identity', 'notifications'].includes(viewParam);
  const canReuseBrief =
    Boolean(initialBriefData) &&
    state.brief.status === 'pending' &&
    !state.brief.q &&
    state.brief.groupBy === 'person';

  const bootTasks = [
    refreshGovernanceData({ full: needsFullGovImmediately }),
    loadBrief({ preloadedData: canReuseBrief ? initialBriefData : null }),
  ];
  if (needsPeopleImmediately) {
    bootTasks.push(loadPeople());
  }
  await Promise.all(bootTasks);

  if (state.pendingDeepWorkItemId) {
    const wiId = state.pendingDeepWorkItemId;
    state.pendingDeepWorkItemId = null;
    await openWorkItemEvidence(wiId, 'brief', { pushHistory: false });
  } else {
    if (viewParam === 'contact' && params.get('person')) {
      await openContactRecord(params.get('person'), { pushHistory: false });
    } else if (viewParam === 'relationships') {
      switchScreen('relationships', { pushHistory: false });
    } else if (viewParam === 'sources') {
      openGovernancePage('connections', null, { pushHistory: false, skipRefresh: true });
    } else if (viewParam === 'identity') {
      openGovernancePage('identity', null, { pushHistory: false, skipRefresh: true });
    } else if (viewParam === 'notifications') {
      openGovernancePage('notifications', null, { pushHistory: false, skipRefresh: true });
    } else if (viewParam === 'model') {
      openGovernancePage('model', null, { pushHistory: false, skipRefresh: true });
    } else if (viewParam === 'mcp') {
      openGovernancePage('mcp', null, { pushHistory: false, skipRefresh: true });
    } else if (viewParam === 'audit') {
      openGovernancePage('audit', null, { pushHistory: false, skipRefresh: true });
    } else {
      switchScreen('brief', { pushHistory: false });
    }
  }
}

async function switchWorkspaceMode(targetMode, { pushHistory = true } = {}) {
  const wantDemo = targetMode === 'demo';
  if (!state.demoPreviewAvailable) {
    if (!wantDemo) {
      showToast('当前为独立样例进程。请在终端停止后运行 npm run start:all 启动持久化真实工作区。', { duration: 5500 });
    }
    return;
  }
  if (Boolean(state.demoOverlayActive) === wantDemo) return;

  if (!$('mail-connection-form-panel').hidden) setMailForm(false);
  state.demoOverlayActive = wantDemo;
  state.sampleData = wantDemo;
  state.workspaceMode = wantDemo ? 'demo' : 'workspace';
  state.brief.q = '';
  state.brief.status = 'pending';
  state.brief.scrollTop = 0;
  if ($('brief-search-input')) $('brief-search-input').value = '';
  if ($('brief-search-clear')) $('brief-search-clear').hidden = true;
  resetTransientState();
  updateModeChrome();

  try {
    const activeHealth = await apiFetch('/api/v1/health');
    state.connectionCount = Number(activeHealth?.counts?.connections || 0);
    state.governance.pendingSuggestionCount = Number(activeHealth?.counts?.identitySuggestions || 0);
    if (Number.isFinite(Number(activeHealth?.counts?.people))) {
      $('nav-people-count').textContent = String(activeHealth.counts.people);
    }
    if ($('nav-sources-count')) {
      $('nav-sources-count').textContent = String(state.connectionCount);
    }
    if (!wantDemo) applyHealthRuntimeState(activeHealth);
  } catch {
    // ignore transient health count fetch error
  }

  switchScreen('brief', { pushHistory: false });
  if (pushHistory) {
    const url = new URL(window.location.href);
    url.searchParams.delete('workItem');
    url.searchParams.delete('person');
    url.searchParams.delete('view');
    if (wantDemo) url.searchParams.set('mode', 'demo');
    else url.searchParams.delete('mode');
    window.history.pushState({}, '', url);
  }
  await loadAuthenticatedWorkspace();
  showToast(wantDemo ? '已切换到样例模式（虚构数据，不影响您的真实工作区）' : '已返回您的真实工作区');
}

async function initApp() {
  const params = new URLSearchParams(window.location.search);
  const deepWorkItem = params.get('workItem');
  if (deepWorkItem) state.pendingDeepWorkItemId = deepWorkItem;
  const requestedDemoMode = params.get('mode') === 'demo';

  $('menu-auth-action').title = state.deviceName;

  try {
    const health = await fetch('/api/v1/health').then((r) => r.json());
    state.requireAuth = Boolean(health?.requireAuth);
    state.demoPreviewAvailable = Boolean(health?.demoPreviewAvailable);
    if (requestedDemoMode && state.demoPreviewAvailable) {
      state.demoOverlayActive = true;
      state.workspaceMode = 'demo';
      state.sampleData = true;
    } else {
      state.demoOverlayActive = false;
      state.workspaceMode = health?.workspaceMode === 'demo' ? 'demo' : 'workspace';
      state.sampleData = Boolean(health?.sampleData);
    }
    state.connectionCount = Number(health?.counts?.connections || 0);
    state.governance.pendingSuggestionCount = Number(health?.counts?.identitySuggestions || 0);
    if (Number.isFinite(Number(health?.counts?.people))) {
      $('nav-people-count').textContent = String(health.counts.people);
    }
    if ($('nav-sources-count')) {
      $('nav-sources-count').textContent = String(state.connectionCount);
    }
    updateModeChrome();
    applyHealthRuntimeState(health);
  } catch {
    state.requireAuth = false;
  }

  if (state.requireAuth && !state.token) {
    showAuthGate();
    return;
  }

  if (state.demoOverlayActive) {
    try {
      const demoHealth = await apiFetch('/api/v1/health');
      state.connectionCount = Number(demoHealth?.counts?.connections || 0);
      state.governance.pendingSuggestionCount = Number(demoHealth?.counts?.identitySuggestions || 0);
      if (Number.isFinite(Number(demoHealth?.counts?.people))) {
        $('nav-people-count').textContent = String(demoHealth.counts.people);
      }
      if ($('nav-sources-count')) {
        $('nav-sources-count').textContent = String(state.connectionCount);
      }
    } catch {
      // fallback to standard load
    }
  }

  try {
    const briefParams = new URLSearchParams({
      groupBy: state.brief.groupBy,
      status: state.brief.status,
      sort: state.brief.sort || 'priority',
      q: state.brief.q,
    });
    if (state.brief.tierFilter) briefParams.set('tier', state.brief.tierFilter);
    const initialBrief = await apiFetch(`/api/v1/brief?${briefParams.toString()}`);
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
      if (target === 'sources') {
        openGovernancePage('connections', btn);
        return;
      }
      if (target === 'identity') {
        openGovernancePage('identity', btn);
        return;
      }
      if (target === 'notifications') {
        openGovernancePage('notifications', btn);
        return;
      }
      switchScreen(target);
      if (target === 'brief') loadBrief();
      if (target === 'relationships') {
        state.relationships.viewMode = 'directory';
        state.relationships.openedFromDirectory = false;
        state.relationships.mobileDetailOpen = false;
        $('contact-layout')?.classList.remove('is-detail-open');
        loadPeople();
      }
    });
  });

  // Workspace <-> Sample Mode seamless switching
  $('workspace-mode-pill')?.addEventListener('click', () => {
    void switchWorkspaceMode(state.sampleData ? 'workspace' : 'demo');
  });
  $('sample-mode-option')?.addEventListener('click', () => {
    void switchWorkspaceMode('demo');
  });
  $('sample-workspace-link')?.addEventListener('click', () => {
    void switchWorkspaceMode('workspace');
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

  // Brief Group, Sort, Tier Filter & Status
  document.querySelectorAll('.brief-group-switch button').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.brief.groupBy = btn.dataset.group;
      loadBrief();
    });
  });

  document.querySelectorAll('.brief-sort-switch button').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.brief.sort = btn.dataset.sort || 'priority';
      loadBrief();
    });
  });

  document.querySelectorAll('[data-brief-tier]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.brief.tierFilter = btn.dataset.briefTier || '';
      loadBrief();
    });
  });

  const contactTierSelect = $('contact-tier-select');
  if (contactTierSelect) {
    contactTierSelect.addEventListener('change', () => {
      state.relationships.tierFilter = contactTierSelect.value || '';
      renderContactList();
    });
  }

  const contactSortSelect = $('contact-sort-select');
  if (contactSortSelect) {
    contactSortSelect.addEventListener('change', () => {
      state.relationships.sort = contactSortSelect.value === 'recent' ? 'recent' : 'priority';
      renderContactList();
    });
  }

  document.querySelectorAll('[data-contact-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.relationships.openedFromDirectory = false;
      state.relationships.viewMode = btn.dataset.contactView === 'directory' ? 'directory' : 'split';
      renderContactList();
    });
  });

  $('contact-directory-back-btn')?.addEventListener('click', () => {
    state.relationships.openedFromDirectory = false;
    state.relationships.viewMode = 'directory';
    state.relationships.mobileDetailOpen = false;
    $('contact-layout')?.classList.remove('is-detail-open');
    renderContactList();
  });

  const contactSearchInput = $('contact-search-input');
  const contactSearchClear = $('contact-search-clear');
  if (contactSearchInput) {
    contactSearchInput.addEventListener('input', () => {
      state.relationships.searchQuery = contactSearchInput.value;
      if (contactSearchClear) contactSearchClear.hidden = !contactSearchInput.value;
      renderContactList();
    });
  }
  if (contactSearchClear) {
    contactSearchClear.addEventListener('click', () => {
      if (contactSearchInput) contactSearchInput.value = '';
      contactSearchClear.hidden = true;
      state.relationships.searchQuery = '';
      renderContactList();
      contactSearchInput?.focus();
    });
  }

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
  $('onboarding-connect-btn')?.addEventListener('click', () => openFirstConnection('mail'));
  $('onboarding-connect-im-btn')?.addEventListener('click', () => openFirstConnection('feishu'));
  $('auth-gate-back-btn')?.addEventListener('click', () => {
    hideAuthGate();
    switchScreen(state.activeScreen || 'brief', { pushHistory: false });
  });

  // Mobile contact step back
  $('contact-mobile-back').addEventListener('click', () => {
    state.relationships.mobileDetailOpen = false;
    state.relationships.openedFromDirectory = false;
    state.relationships.viewMode = 'directory';
    $('contact-layout').classList.remove('is-detail-open');
    renderContactList();
  });

  // Evidence mobile segmented tabs (in-place toggle, zero DOM rebuild)
  document.querySelectorAll('[data-evidence-pane]').forEach((btn) => {
    btn.addEventListener('click', () => {
      updateEvidenceActivePane(btn.dataset.evidencePane);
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
  $('menu-mode-switch')?.addEventListener('click', () => {
    closeAccountMenu();
    void switchWorkspaceMode(state.sampleData ? 'workspace' : 'demo');
  });
  $('menu-auth-action').addEventListener('click', () => {
    closeAccountMenu();
    showAuthGate();
  });
  mobileAccountBtn.addEventListener('click', () => toggleAccountMenu(mobileAccountBtn));

  // Account workspace events
  document.querySelectorAll('[data-source-form-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setSourceFormTab(btn.dataset.sourceFormTab);
    });
  });
  $('mail-driver').addEventListener('change', () => {
    $('mail-connection-form').querySelectorAll('[data-mail-secret]').forEach((field) => { field.value = ''; });
    updateMailFormFields();
  });
  $('mail-connection-form').addEventListener('submit', (event) =>
    submitMailConnection(event, { apiFetch, refreshGovernanceData }),
  );
  $('feishu-connection-form')?.addEventListener('submit', (event) =>
    submitFeishuConnection(event, { apiFetch, refreshGovernanceData }),
  );
  $('feishu-discover-chats-btn')?.addEventListener('click', () => {
    void discoverFeishuChats({ apiFetch });
  });
  $('dingtalk-connection-form')?.addEventListener('submit', (event) =>
    submitDingtalkConnection(event, { apiFetch, refreshGovernanceData }),
  );
  $('wecom-connection-form')?.addEventListener('submit', (event) =>
    submitWecomConnection(event, { apiFetch, refreshGovernanceData }),
  );
  $('webhook-connection-form')?.addEventListener('submit', (event) =>
    submitWebhookConnection(event, { apiFetch, refreshGovernanceData }),
  );
  $('mail-test-btn')?.addEventListener('click', () => {
    void testDraftSourceConnection('mail', { apiFetch });
  });
  $('feishu-test-btn')?.addEventListener('click', () => {
    void testDraftSourceConnection('feishu', { apiFetch });
  });
  $('dingtalk-test-btn')?.addEventListener('click', () => {
    void testDraftSourceConnection('dingtalk', { apiFetch });
  });
  $('wecom-test-btn')?.addEventListener('click', () => {
    void testDraftSourceConnection('wecom', { apiFetch });
  });
  $('mail-form-cancel').addEventListener('click', () => {
    setMailForm(false);
    $('mail-add-btn')?.focus();
  });
  document.querySelectorAll('[data-gov-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.govTab !== 'connections') setMailForm(false);
      state.governance.tab = btn.dataset.govTab;
      updateNavigationChrome();
      updateBrowserUrl(false);
      renderGovernanceBody();
      renderWorkspaceStatusBanners();
      if (state.governance.tab === 'model') void refreshModelSettings();
      else if (state.governance.tab === 'mcp') void refreshMcpSetup();
      else if (state.governance.tab === 'audit') void refreshAuditEvents();
      else void refreshGovernanceData();
    });
  });

  // Draft drawer events
  $('draft-close-btn').addEventListener('click', () => closeDraftDrawer({ restoreFocus: true }));
  $('draft-backdrop').addEventListener('click', () => closeDraftDrawer({ restoreFocus: true }));
  $('draft-textarea').addEventListener('input', (e) => {
    const wiId = state.evidence.item?.id;
    if (wiId) {
      setBoundedMapEntry(state.evidence.draftDirtyByItem, wiId, e.target.value);
      setBoundedMapEntry(
        state.evidence.draftEditCounterByItem,
        wiId,
        (state.evidence.draftEditCounterByItem.get(wiId) || 0) + 1,
      );
    }
    $('draft-copy-label').textContent = '复制';
    $('draft-status-text').textContent = '有未保存改动';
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
        $('draft-status-text').textContent = 'AI 生成失败，已填入基础模板（请核对后修改）';
        showToast('AI 生成草稿失败，已切换为基础模板', { error: true });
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
    downloadCalendarIcs({ title, dtVal, tz });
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
    const wantDemo = params.get('mode') === 'demo' && state.demoPreviewAvailable;
    if (Boolean(state.demoOverlayActive) !== wantDemo) {
      void switchWorkspaceMode(wantDemo ? 'demo' : 'workspace', { pushHistory: false });
      return;
    }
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
    } else if (view === 'identity') {
      openGovernancePage('identity', null, { pushHistory: false });
    } else if (view === 'notifications') {
      openGovernancePage('notifications', null, { pushHistory: false });
    } else if (view === 'model') {
      openGovernancePage('model', null, { pushHistory: false });
    } else if (view === 'mcp') {
      openGovernancePage('mcp', null, { pushHistory: false });
    } else if (view === 'audit') {
      openGovernancePage('audit', null, { pushHistory: false });
    } else {
      switchScreen('brief', { pushHistory: false });
      loadBrief();
    }
  });
}

bindEvents();
initApp();
