export const TOKEN_STORAGE_KEY = 'briefdesk_session_token';
export const DEVICE_STORAGE_KEY = 'briefdesk_device_name';

export const CHANNEL_LABELS = {
  email: '邮件',
  feishu: '飞书',
  dingtalk: '钉钉',
  wecom: '企微',
  msgraph: 'M365',
  public: '公开信源',
  webhook: 'Agent / Webhook',
};

export const WORK_ITEM_STATUS = {
  published: { label: '待处理', tone: 'tone-priority' },
  pending_verification: { label: '待核实', tone: 'tone-gold' },
  stale: { label: '需重算', tone: 'tone-error' },
  completed: { label: '已完成', tone: 'tone-green' },
  muted: { label: '已静音', tone: 'tone-neutral' },
};

export const COVERAGE_META = {
  complete: { label: '覆盖完整', tone: 'tone-green' },
  partial: { label: '部分覆盖', tone: 'tone-gold' },
  gap: { label: '存在缺口', tone: 'tone-error' },
  pending: { label: '待首次同步', tone: 'tone-neutral' },
};

export const DECISION_ACTIONS = [
  { action: 'proceed', label: '继续推进' },
  { action: 'verify', label: '先核实' },
  { action: 'defer', label: '稍后处理' },
  { action: 'close', label: '标记完成' },
  { action: 'mute', label: '静音' },
];

export const BRIEF_DELIVERY_LABELS = {
  delivered: '飞书已送达',
  pending: '飞书投递中',
  failed: '飞书发送失败',
  unknown: '飞书投递结果未知',
  blocked: '飞书暂未投递',
  not_attempted: '飞书尚未投递',
};

export const BRIEF_DELIVERY_REASONS = {
  notifier_not_configured: '未配置飞书通知',
  recipient_not_approved: '接收人未获批准',
  quiet_hours: '免打扰时段',
  rule_disabled: '规则已停用',
  rule_deleted: '规则已删除',
  rule_changed: '规则已变更，等待重新生成',
  dispatch_failed: '发起投递失败',
};

export const SYNC_FREQUENCY_OPTIONS = [
  { value: 60_000, label: '每 1 分钟' },
  { value: 300_000, label: '每 5 分钟' },
  { value: 900_000, label: '每 15 分钟' },
  { value: 1_800_000, label: '每 30 分钟' },
  { value: 3_600_000, label: '每 1 小时' },
  { value: 0, label: '仅手动同步' },
];

export function formatSyncIntervalLabel(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return '仅手动同步';
  if (num < 60_000) return `每 ${Math.round(num / 1000)} 秒`;
  if (num % 3_600_000 === 0) return `每 ${num / 3_600_000} 小时`;
  if (num % 60_000 === 0) return `每 ${num / 60_000} 分钟`;
  return `每 ${Math.round(num / 1000)} 秒`;
}

export const state = {
  requireAuth: false,
  workspaceMode: 'workspace',
  sampleData: false,
  demoPreviewAvailable: false,
  demoOverlayActive: false,
  connectionCount: 0,
  workerRunning: true,
  modelProvider: 'mock',
  modelIsMock: false,
  dismissedModelNotice: false,
  token: localStorage.getItem(TOKEN_STORAGE_KEY) || '',
  deviceName: localStorage.getItem(DEVICE_STORAGE_KEY) || '私有实例',
  authenticated: false,
  pendingDeepWorkItemId: null,

  activeScreen: 'brief', // brief | relationships | governance | evidence | contact-record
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
    loaded: false,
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
    loaded: false,
    pendingSuggestionCount: 0,
    tab: 'connections', // connections | identity | notifications
    sourceFormTab: 'mail', // mail | feishu | wecom
    syncSettings: {
      enabled: true,
      defaultIntervalMs: 300_000,
      updatedAt: null,
      presets: SYNC_FREQUENCY_OPTIONS,
    },
    returnTo: 'brief',
    connections: [],
    suggestions: [],
    notifications: [],
    notificationRules: [],
    briefRuns: [],
    briefRunsUnavailable: false,
    modelData: null,
    mcpData: null,
    auditData: null,
    auditCategory: 'all',
    triggerEl: null,
  },

  lastSyncAt: null,
  syncStatus: 'ready', // ready | syncing
  isComposingSearch: false,
};

export function setBoundedMapEntry(map, key, value, maxEntries = 64) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

export function resolveApiPath(path) {
  const raw = String(path || '');
  if (state.demoOverlayActive && raw.startsWith('/api/v1/') && !raw.startsWith('/api/v1/demo/')) {
    return `/api/v1/demo/${raw.slice('/api/v1/'.length)}`;
  }
  return raw;
}

export function resetTransientState() {
  state.relationships.loaded = false;
  state.relationships.people = [];
  state.relationships.selectedPersonId = null;
  state.relationships.recordPersonId = null;
  state.relationships.selectedDetail = null;
  state.governance.loaded = false;
  state.governance.connections = [];
  state.governance.suggestions = [];
  state.governance.notifications = [];
  state.governance.briefRuns = [];
  state.governance.modelData = null;
  state.governance.mcpData = null;
  state.governance.auditData = null;
  state.governance.auditCategory = 'all';
  state.evidence.workItemId = null;
  state.evidence.item = null;
  state.evidence.decisionNotes.clear();
  state.evidence.draftDirtyByItem.clear();
  state.evidence.draftEditCounterByItem.clear();
}
