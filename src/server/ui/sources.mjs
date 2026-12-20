import { $, clearNode, el, showToast } from './dom.mjs';
import { SYNC_FREQUENCY_OPTIONS, formatSyncIntervalLabel, state } from './state.mjs';

export const MAIL_PRESETS = {
  msgraph: {
    driver: 'msgraph',
    label: 'Microsoft 365 / Outlook',
    scopeLabel: '文件夹 ID',
    example: 'Inbox, SentItems',
    defaultScopes: 'Inbox, SentItems',
    hint: '填写要同步的 Outlook 文件夹 ID，多个用逗号分隔（例如 Inbox, SentItems）。',
  },
  gmail: {
    driver: 'gmail',
    label: 'Gmail / Google Workspace',
    scopeLabel: '标签 ID',
    example: 'INBOX, SENT',
    defaultScopes: 'INBOX, SENT',
    hint: '填写要同步的 Gmail 标签 ID，多个用逗号分隔（例如 INBOX, SENT）。',
  },
  exmail: {
    driver: 'imap',
    label: '腾讯企业邮箱（IMAP）',
    scopeLabel: '文件夹路径',
    example: 'INBOX, Sent Messages',
    defaultScopes: 'INBOX, Sent Messages',
    host: 'imap.exmail.qq.com',
    port: '993',
    hint: '已自动填入腾讯企业邮箱服务器 imap.exmail.qq.com (TLS 993)。请在腾讯企业邮「设置 → 客户端设置」开启 IMAP 并使用客户端专用密码。',
  },
  qqmail: {
    driver: 'imap',
    label: 'QQ 邮箱（IMAP）',
    scopeLabel: '文件夹路径',
    example: 'INBOX, Sent Messages',
    defaultScopes: 'INBOX, Sent Messages',
    host: 'imap.qq.com',
    port: '993',
    hint: '已自动填入 QQ 邮箱服务器 imap.qq.com (TLS 993)。请在 QQ 邮箱「设置 → 账户」开启 IMAP 并填入 16 位授权码。',
  },
  aliyun: {
    driver: 'imap',
    label: '阿里企业邮箱（IMAP）',
    scopeLabel: '文件夹路径',
    example: 'INBOX, Sent',
    defaultScopes: 'INBOX, Sent',
    host: 'imap.qiye.aliyun.com',
    port: '993',
    hint: '已自动填入阿里企业邮箱服务器 imap.qiye.aliyun.com (TLS 993)。请使用企业邮箱账号及三方客户端安全密码。',
  },
  netease: {
    driver: 'imap',
    label: '网易企业邮箱（IMAP）',
    scopeLabel: '文件夹路径',
    example: 'INBOX, Sent',
    defaultScopes: 'INBOX, Sent',
    host: 'imaphz.qiye.163.com',
    port: '993',
    hint: '已自动填入网易企业邮箱服务器 imaphz.qiye.163.com (TLS 993)。请使用客户端授权密码。',
  },
  imap: {
    driver: 'imap',
    label: '通用 IMAP',
    scopeLabel: '文件夹路径',
    example: 'INBOX, Sent',
    defaultScopes: 'INBOX, Sent',
    host: '',
    port: '993',
    hint: '填写要只读同步（EXAMINE）的 IMAP 文件夹路径，多个用逗号分隔（例如 INBOX, Sent）。',
  },
};

export const MAIL_DRIVER_MARKS = { msgraph: 'M365', gmail: 'G', imap: 'IMAP' };

export const MAIL_PRESET_LABELS = {
  exmail: '腾讯企业邮箱（IMAP）',
  qqmail: 'QQ 邮箱（IMAP）',
  aliyun: '阿里企业邮箱（IMAP）',
  netease: '网易企业邮箱（IMAP）',
};

const SOURCE_FORM_ERRORS = {
  invalid_mail_name: '请填写连接名称。',
  invalid_mail_scopes: '请输入有效的文件夹或标签，最多 20 个。',
  invalid_imap_credentials: '请核对 IMAP 服务器、TLS 端口、邮箱账号和客户端专用密码 / 授权码。',
  invalid_mail_oauth_credentials: '请输入可用的访问令牌，或填写刷新令牌和应用凭证。',
  invalid_msgraph_tenant: '请填写有效的 Microsoft 租户 ID。',
  invalid_feishu_name: '请填写飞书连接名称。',
  invalid_feishu_credentials: '请填写有效的飞书 App ID 和 App Secret。',
  invalid_feishu_chats: '群 Chat ID 格式无效或超出数量上限（最多 50 个）。',
  invalid_feishu_base_url: '请填写合法的 http(s) 飞书 API 地址。',
  invalid_lookback_days: '首次回溯天数需在 1 到 90 天之间。',
  invalid_wecom_name: '请填写企业微信连接名称。',
  invalid_wecom_credentials: '请填写有效的企业 Corp ID 和 Sidecar 访问令牌。',
  invalid_wecom_sidecar_url: '请填写合法的 http(s) 会话存档 Sidecar 地址（例如 http://wecom-sidecar:3460）。',
  invalid_wecom_rooms: '群 Room ID 格式无效或超出数量上限（最多 100 个）。',
  invalid_webhook_name: '请填写 Webhook 连接名称。',
  invalid_webhook_secret: '自定义 Webhook 密钥至少需要 12 个字符且不能包含控制字符。',
  invalid_project_name: '项目名称过长（最多 120 字符）。',
  invalid_organization_name: '企业/团队名称过长（最多 120 字符）。',
  invalid_sync_interval: '请选择有效的同步频率。',
};

function parseIntervalSelection(raw) {
  if (raw === '' || raw === 'inherit' || raw === null || raw === undefined) return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

export function setSourceFormOpen(open, tab = null) {
  const panel = $('mail-connection-form-panel');
  if (!panel) return;
  panel.hidden = !open;
  const govBody = $('governance-body');
  if (govBody) govBody.hidden = open;
  if (tab) {
    state.governance.sourceFormTab = tab;
  }
  if (!open) {
    for (const formId of ['mail-connection-form', 'feishu-connection-form', 'wecom-connection-form', 'webhook-connection-form']) {
      $(formId)?.reset();
    }
    for (const errId of ['mail-form-error', 'feishu-form-error', 'wecom-form-error', 'webhook-form-error']) {
      const node = $(errId);
      if (node) {
        node.hidden = true;
        node.textContent = '';
      }
    }
    const whCreated = $('webhook-created-box');
    if (whCreated) {
      clearNode(whCreated);
      whCreated.hidden = true;
    }
    const discovered = $('feishu-discovered-chats');
    if (discovered) {
      clearNode(discovered);
      discovered.hidden = true;
    }
    const discoverStatus = $('feishu-discover-status');
    if (discoverStatus) {
      discoverStatus.textContent = '';
      discoverStatus.hidden = true;
    }
    return;
  }
  setSourceFormTab(state.governance.sourceFormTab || 'mail');
}

export function setSourceFormTab(tab = 'mail') {
  const activeTab = ['mail', 'feishu', 'wecom', 'webhook'].includes(tab) ? tab : 'mail';
  state.governance.sourceFormTab = activeTab;

  document.querySelectorAll('[data-source-form-tab]').forEach((btn) => {
    const active = btn.dataset.sourceFormTab === activeTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  const forms = {
    mail: $('mail-connection-form'),
    feishu: $('feishu-connection-form'),
    wecom: $('wecom-connection-form'),
    webhook: $('webhook-connection-form'),
  };
  for (const [key, node] of Object.entries(forms)) {
    if (node) node.hidden = key !== activeTab;
  }

  const heading = $('source-form-title');
  if (heading) {
    heading.textContent =
      activeTab === 'feishu'
        ? '连接飞书来源'
        : activeTab === 'wecom'
          ? '连接企业微信（会话存档）'
          : activeTab === 'webhook'
            ? '创建 Agent / Webhook 推送端点'
            : '添加邮箱';
  }

  if (activeTab === 'mail') {
    updateMailFormFields();
    $('mail-driver')?.focus();
  } else if (activeTab === 'feishu') {
    $('feishu-display-name')?.focus();
  } else if (activeTab === 'wecom') {
    $('wecom-display-name')?.focus();
  } else {
    $('webhook-display-name')?.focus();
  }
}

export function updateMailFormFields() {
  const driverSelect = $('mail-driver');
  if (!driverSelect) return;
  const presetKey = driverSelect.value || 'msgraph';
  const preset = MAIL_PRESETS[presetKey] || MAIL_PRESETS.imap;
  const isImap = preset.driver === 'imap';

  $('mail-oauth-fields').hidden = isImap;
  $('mail-oauth-fields').disabled = isImap;
  $('mail-imap-fields').hidden = !isImap;
  $('mail-imap-fields').disabled = !isImap;
  $('mail-tenant-label').hidden = preset.driver !== 'msgraph';
  $('mail-scope-label').textContent = preset.scopeLabel;
  $('mail-scopes').placeholder = preset.example;
  $('mail-scope-hint').textContent = preset.hint;

  const form = $('mail-connection-form');
  if (isImap && form) {
    const hostInput = form.elements.namedItem('host');
    const portInput = form.elements.namedItem('port');
    const scopesInput = $('mail-scopes');
    if (hostInput && preset.host !== undefined) {
      hostInput.value = preset.host;
    }
    if (portInput && preset.port) {
      portInput.value = preset.port;
    }
    if (scopesInput && (!scopesInput.value.trim() || Object.values(MAIL_PRESETS).some((p) => p.defaultScopes === scopesInput.value.trim()))) {
      scopesInput.value = preset.defaultScopes;
    }
  } else if (form) {
    const scopesInput = $('mail-scopes');
    if (scopesInput && Object.values(MAIL_PRESETS).some((p) => p.defaultScopes === scopesInput.value.trim())) {
      scopesInput.value = preset.defaultScopes;
    }
  }
}

export async function submitMailConnection(event, { apiFetch, refreshGovernanceData }) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = new FormData(form);
  const presetKey = String(data.get('driver') || 'msgraph');
  const preset = MAIL_PRESETS[presetKey] || MAIL_PRESETS.imap;
  const driver = preset.driver;
  const scopes = String(data.get('scopes') || '').split(/[\n,，]+/).map((value) => value.trim()).filter(Boolean);
  const syncIntervalMs = parseIntervalSelection(data.get('syncIntervalMs'));
  const credential = driver === 'imap'
    ? {
        host: String(data.get('host') || '').trim(),
        port: Number(data.get('port') || 993),
        user: String(data.get('user') || '').trim(),
        pass: String(data.get('pass') || ''),
      }
    : {
        accessToken: String(data.get('accessToken') || '').trim(),
        refreshToken: String(data.get('refreshToken') || '').trim(),
        clientId: String(data.get('clientId') || '').trim(),
        clientSecret: String(data.get('clientSecret') || '').trim(),
        tenantId: driver === 'msgraph' ? String(data.get('tenantId') || '').trim() : '',
      };

  const button = $('mail-form-submit');
  const errorBox = $('mail-form-error');
  button.disabled = true;
  errorBox.hidden = true;
  try {
    await apiFetch('/api/v1/mail-connections', {
      method: 'POST',
      body: JSON.stringify({
        driver,
        preset: presetKey,
        displayName: String(data.get('displayName') || '').trim(),
        ...(scopes.length ? { scopes } : {}),
        ...(syncIntervalMs !== null ? { syncIntervalMs } : {}),
        credential,
      }),
    });
    setSourceFormOpen(false);
    showToast(`已保存「${preset.label}」连接，可在下方立即同步或设置自动获取频率`);
    await refreshGovernanceData({ full: true });
    $('mail-add-btn')?.focus();
  } catch (error) {
    if (error.status === 401) return;
    errorBox.textContent = SOURCE_FORM_ERRORS[error.payload?.error] || '无法保存邮箱连接，请核对后重试。';
    errorBox.hidden = false;
  } finally {
    button.disabled = false;
  }
}

export async function discoverFeishuChats({ apiFetch }) {
  const form = $('feishu-connection-form');
  const btn = $('feishu-discover-chats-btn');
  const statusEl = $('feishu-discover-status');
  const listEl = $('feishu-discovered-chats');
  const errorBox = $('feishu-form-error');
  if (!form || !btn || !listEl) return;

  const appId = String(form.elements.namedItem('appId')?.value || '').trim();
  const appSecret = String(form.elements.namedItem('appSecret')?.value || '').trim();
  if (!appId || !appSecret) {
    if (errorBox) {
      errorBox.textContent = '请先填写飞书 App ID 和 App Secret，再拉取可同步群列表。';
      errorBox.hidden = false;
    }
    return;
  }

  if (errorBox) errorBox.hidden = true;
  btn.disabled = true;
  btn.textContent = '拉取中…';
  if (statusEl) {
    statusEl.textContent = '正在验证飞书应用并拉取机器人已加入的群聊…';
    statusEl.hidden = false;
  }

  try {
    const res = await apiFetch('/api/v1/feishu/chats/discover', {
      method: 'POST',
      body: JSON.stringify({ appId, appSecret }),
    });

    const displayNameInput = form.elements.namedItem('displayName');
    const orgInput = form.elements.namedItem('organizationName');
    if (displayNameInput && !displayNameInput.value.trim() && res.botName) {
      displayNameInput.value = res.botName;
    }
    if (orgInput && !orgInput.value.trim() && res.orgName) {
      orgInput.value = res.orgName;
    }

    const chats = Array.isArray(res.chats) ? res.chats : [];
    const chatIdsInput = form.elements.namedItem('chatIds');
    const currentSelected = new Set(
      String(chatIdsInput?.value || '')
        .split(/[\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    );

    clearNode(listEl);
    if (chats.length === 0) {
      listEl.hidden = true;
      if (statusEl) {
        statusEl.textContent = '凭证验证成功，但机器人尚未加入任何群聊；请在飞书将机器人拉进项目群后再试。';
        statusEl.hidden = false;
      }
      showToast('飞书凭证验证成功，暂未发现机器人所在群聊');
      return;
    }

    const syncSelectedToInput = () => {
      if (!chatIdsInput) return;
      const checkedIds = [...listEl.querySelectorAll('input[type="checkbox"]:checked')].map((box) => box.value);
      chatIdsInput.value = checkedIds.join(', ');
    };

    const toolbar = el('div', { class: 'feishu-chat-picker-bar' },
      el('span', { text: `发现 ${chats.length} 个可同步群聊（勾选即自动填入下方）` }),
      el('div', { class: 'feishu-chat-picker-actions' },
        el('button', {
          type: 'button',
          class: 'btn-ghost btn-sm',
          text: '全选',
          onClick: () => {
            listEl.querySelectorAll('input[type="checkbox"]').forEach((box) => { box.checked = true; });
            syncSelectedToInput();
          },
        }),
        el('button', {
          type: 'button',
          class: 'btn-ghost btn-sm',
          text: '清空',
          onClick: () => {
            listEl.querySelectorAll('input[type="checkbox"]').forEach((box) => { box.checked = false; });
            syncSelectedToInput();
          },
        }),
      ),
    );
    listEl.appendChild(toolbar);

    const grid = el('div', { class: 'feishu-chat-picker-list' });
    for (const chat of chats) {
      const box = el('input', {
        type: 'checkbox',
        value: chat.chatId,
        checked: currentSelected.size === 0 ? false : currentSelected.has(chat.chatId),
      });
      box.addEventListener('change', syncSelectedToInput);
      grid.appendChild(
        el('label', { class: 'feishu-chat-option' },
          box,
          el('span', { class: 'feishu-chat-option-copy' },
            el('strong', { text: chat.name || chat.chatId }),
            el('small', { text: `${chat.external ? '外部群 · ' : ''}${chat.chatId}` }),
          ),
        ),
      );
    }
    listEl.appendChild(grid);
    listEl.hidden = false;

    if (statusEl) {
      const meta = [res.orgName, res.botName].filter(Boolean).join(' · ');
      statusEl.textContent = `${meta ? `${meta} · ` : ''}拉取成功，共 ${chats.length} 个群聊。`;
      statusEl.hidden = false;
    }
    showToast(`已拉取 ${chats.length} 个飞书群聊，请勾选需要同步的群`);
  } catch (error) {
    if (error.status === 401 && error.payload?.error === 'session_revoked_or_invalid') return;
    listEl.hidden = true;
    if (statusEl) statusEl.hidden = true;
    if (errorBox) {
      errorBox.textContent = error.payload?.message || '无法拉取飞书群列表，请核对 App ID、App Secret 及 im:chat:readonly 权限。';
      errorBox.hidden = false;
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '拉取可同步群列表';
  }
}

export async function submitFeishuConnection(event, { apiFetch, refreshGovernanceData }) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = new FormData(form);
  const syncIntervalMs = parseIntervalSelection(data.get('syncIntervalMs'));
  const button = $('feishu-form-submit');
  const errorBox = $('feishu-form-error');
  button.disabled = true;
  errorBox.hidden = true;
  try {
    await apiFetch('/api/v1/source-connections', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'feishu',
        displayName: String(data.get('displayName') || '').trim(),
        organizationName: String(data.get('organizationName') || '').trim(),
        chatIds: String(data.get('chatIds') || ''),
        lookbackDays: Number(data.get('lookbackDays') || 7),
        ...(syncIntervalMs !== null ? { syncIntervalMs } : {}),
        credential: {
          appId: String(data.get('appId') || '').trim(),
          appSecret: String(data.get('appSecret') || '').trim(),
        },
      }),
    });
    setSourceFormOpen(false);
    showToast('已保存飞书连接，可在下方立即同步或设置自动获取频率');
    await refreshGovernanceData({ full: true });
  } catch (error) {
    if (error.status === 401) return;
    errorBox.textContent = SOURCE_FORM_ERRORS[error.payload?.error] || '无法保存飞书连接，请核对凭证后重试。';
    errorBox.hidden = false;
  } finally {
    button.disabled = false;
  }
}

export async function submitWecomConnection(event, { apiFetch, refreshGovernanceData }) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = new FormData(form);
  const syncIntervalMs = parseIntervalSelection(data.get('syncIntervalMs'));
  const button = $('wecom-form-submit');
  const errorBox = $('wecom-form-error');
  button.disabled = true;
  errorBox.hidden = true;
  try {
    await apiFetch('/api/v1/source-connections', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'wecom',
        displayName: String(data.get('displayName') || '').trim(),
        organizationName: String(data.get('organizationName') || '').trim(),
        approvedRooms: String(data.get('approvedRooms') || ''),
        ...(syncIntervalMs !== null ? { syncIntervalMs } : {}),
        credential: {
          corpId: String(data.get('corpId') || '').trim(),
          sidecarUrl: String(data.get('sidecarUrl') || '').trim(),
          sidecarToken: String(data.get('sidecarToken') || '').trim(),
          corpSecret: String(data.get('corpSecret') || '').trim(),
        },
      }),
    });
    setSourceFormOpen(false);
    showToast('已保存企业微信连接，可在下方立即同步或设置自动获取频率');
    await refreshGovernanceData({ full: true });
  } catch (error) {
    if (error.status === 401) return;
    errorBox.textContent = SOURCE_FORM_ERRORS[error.payload?.error] || '无法保存企业微信连接，请核对配置后重试。';
    errorBox.hidden = false;
  } finally {
    button.disabled = false;
  }
}

export async function submitWebhookConnection(event, { apiFetch, refreshGovernanceData }) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = new FormData(form);
  const button = $('webhook-form-submit');
  const errorBox = $('webhook-form-error');
  const createdBox = $('webhook-created-box');
  button.disabled = true;
  errorBox.hidden = true;
  try {
    const res = await apiFetch('/api/v1/source-connections', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'webhook',
        displayName: String(data.get('displayName') || '').trim(),
        defaultProjectName: String(data.get('defaultProjectName') || '').trim(),
        ...(String(data.get('webhookSecret') || '').trim()
          ? { webhookSecret: String(data.get('webhookSecret') || '').trim() }
          : {}),
      }),
    });
    const wh = res.webhook || {};
    const fullUrl = `${window.location.origin}${wh.ingestPath || ''}`;
    const curlExample = [
      `curl -X POST "${fullUrl}" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -H "X-BriefDesk-Webhook-Secret: ${wh.secret || ''}" \\`,
      `  -d '{"title":"每日进展汇报","sender":"Research Agent","text":"已完成竞品更新核查，请确认下一步动作。"}'`,
    ].join('\n');

    if (createdBox) {
      clearNode(createdBox);
      createdBox.appendChild(el('strong', { text: 'Webhook 端点已创建（密钥仅本次展示，请妥善保存）' }));
      createdBox.appendChild(el('pre', { class: 'mcp-code-block', text: curlExample }));
      createdBox.appendChild(
        el('div', { class: 'gov-actions' },
          el('button', {
            type: 'button',
            class: 'btn-secondary btn-sm',
            text: '复制 curl 示例',
            onClick: async () => {
              try {
                await navigator.clipboard.writeText(curlExample);
                showToast('已复制 Webhook 推送示例命令');
              } catch {
                showToast('复制失败，请手动选中复制', { error: true });
              }
            },
          }),
          el('button', {
            type: 'button',
            class: 'btn-primary btn-sm',
            text: '完成并返回来源列表',
            onClick: () => setSourceFormOpen(false),
          }),
        ),
      );
      createdBox.hidden = false;
    }
    showToast('已创建 Webhook 接收端点，请复制保存密钥');
    await refreshGovernanceData({ full: true });
  } catch (error) {
    if (error.status === 401) return;
    errorBox.textContent = SOURCE_FORM_ERRORS[error.payload?.error] || '无法创建 Webhook 端点，请核对名称与密钥后重试。';
    errorBox.hidden = false;
  } finally {
    button.disabled = false;
  }
}

export function renderGlobalSyncScheduleCard({ apiFetch, refreshGovernanceData }) {
  const settings = state.governance.syncSettings || { enabled: true, defaultIntervalMs: 300_000 };
  const presets = Array.isArray(settings.presets) && settings.presets.length
    ? settings.presets
    : SYNC_FREQUENCY_OPTIONS;

  const isEnabled = settings.enabled !== false && Number(settings.defaultIntervalMs) > 0;
  const statusLabel = isEnabled
    ? `已开启 · 默认${formatSyncIntervalLabel(settings.defaultIntervalMs)}`
    : settings.enabled === false
      ? '已关闭（仅手动同步）'
      : '仅手动同步';

  const toggleInput = el('input', {
    type: 'checkbox',
    id: 'global-sync-enabled',
    checked: settings.enabled !== false,
  });

  const intervalSelect = el(
    'select',
    {
      id: 'global-sync-interval',
      class: 'source-schedule-select',
      'aria-label': '默认自动获取频率',
      disabled: settings.enabled === false,
    },
    ...presets.map((preset) =>
      el('option', {
        value: String(preset.value),
        text: preset.label,
        selected: Number(settings.defaultIntervalMs) === Number(preset.value),
      }),
    ),
  );
  // Ensure custom env intervals are preserved in the dropdown if not in standard presets
  if (!presets.some((p) => Number(p.value) === Number(settings.defaultIntervalMs))) {
    intervalSelect.insertBefore(
      el('option', {
        value: String(settings.defaultIntervalMs),
        text: `${formatSyncIntervalLabel(settings.defaultIntervalMs)}（当前）`,
        selected: true,
      }),
      intervalSelect.firstChild,
    );
  }

  toggleInput.addEventListener('change', () => {
    intervalSelect.disabled = !toggleInput.checked;
  });

  const saveBtn = el('button', {
    type: 'button',
    id: 'global-sync-save-btn',
    class: 'btn-secondary btn-sm',
    text: '保存频率',
    onClick: async () => {
      saveBtn.disabled = true;
      try {
        const enabled = Boolean(toggleInput.checked);
        const defaultIntervalMs = Number(intervalSelect.value);
        const res = await apiFetch('/api/v1/sync/settings', {
          method: 'PUT',
          body: JSON.stringify({ enabled, defaultIntervalMs }),
        });
        if (res.settings) state.governance.syncSettings = res.settings;
        if (Array.isArray(res.connections)) state.governance.connections = res.connections;
        showToast(
          enabled && defaultIntervalMs > 0
            ? `已保存自动同步频率（${formatSyncIntervalLabel(defaultIntervalMs)}），后台 Worker 将自动生效`
            : '已切换为仅手动同步',
        );
        await refreshGovernanceData({ full: false });
      } catch (err) {
        if (err.status !== 401) showToast(`保存同步频率失败: ${err.message}`, { error: true });
      } finally {
        saveBtn.disabled = false;
      }
    },
  });

  return el('section', { class: 'sync-schedule-card', 'aria-label': '默认定时获取频率设置' },
    el('div', { class: 'sync-schedule-head' },
      el('div', { class: 'sources-schedule-meta' },
        el('h3', { text: '默认自动获取' }),
        el('span', {
          class: `status-badge ${isEnabled ? 'tone-green' : 'tone-neutral'}`,
          id: 'global-sync-status-badge',
          text: statusLabel,
        }),
      ),
      el('span', { class: 'sync-schedule-note', text: '仅作为新接入或未单独设置的渠道默认值；已接入渠道可在各自卡片内单独调整时间。' }),
    ),
    el('div', { class: 'sync-schedule-controls' },
      el('label', { class: 'sync-toggle-label' },
        toggleInput,
        el('span', { text: '开启默认定时自动获取' }),
      ),
      el('label', { class: 'sync-select-label' },
        el('span', { text: '默认频率' }),
        intervalSelect,
      ),
      saveBtn,
    ),
  );
}

export function renderConnectionScheduleBar(conn, { apiFetch, refreshGovernanceData }) {
  const schedule = conn.syncSchedule || {};
  const globalSettings = state.governance.syncSettings || { enabled: true, defaultIntervalMs: 300_000 };
  const presets = Array.isArray(globalSettings.presets) && globalSettings.presets.length
    ? globalSettings.presets
    : SYNC_FREQUENCY_OPTIONS;

  const currentVal =
    schedule.mode === 'manual'
      ? '0'
      : schedule.mode === 'custom' && schedule.intervalMs
        ? String(schedule.intervalMs)
        : 'inherit';

  const select = el(
    'select',
    {
      class: 'source-schedule-select',
      'aria-label': `${conn.sourceLabel || conn.displayName} 自动同步频率`,
      disabled: conn.status === 'revoked',
    },
    el('option', {
      value: 'inherit',
      text: `跟随全局（${formatSyncIntervalLabel(globalSettings.defaultIntervalMs)}）`,
      selected: currentVal === 'inherit',
    }),
    ...presets.map((preset) =>
      el('option', {
        value: String(preset.value),
        text: preset.label,
        selected: currentVal === String(preset.value),
      }),
    ),
  );

  if (currentVal !== 'inherit' && !presets.some((p) => String(p.value) === currentVal)) {
    select.appendChild(
      el('option', {
        value: currentVal,
        text: `${formatSyncIntervalLabel(Number(currentVal))}（当前）`,
        selected: true,
      }),
    );
  }

  select.addEventListener('change', async () => {
    select.disabled = true;
    try {
      const nextVal = parseIntervalSelection(select.value);
      await apiFetch(`/api/v1/connections/${encodeURIComponent(conn.id)}/schedule`, {
        method: 'PATCH',
        body: JSON.stringify({ syncIntervalMs: nextVal }),
      });
      showToast(
        nextVal === null
          ? `已将「${conn.sourceLabel || conn.displayName}」设为跟随全局频率`
          : `已将「${conn.sourceLabel || conn.displayName}」频率更新为${formatSyncIntervalLabel(nextVal)}`,
      );
      await refreshGovernanceData({ full: false });
    } catch (err) {
      if (err.status !== 401) showToast(`更新频率失败: ${err.message}`, { error: true });
    } finally {
      select.disabled = conn.status === 'revoked';
    }
  });

  const isPaused = conn.status === 'paused';
  const pauseBtn = conn.status === 'revoked'
    ? null
    : el('button', {
        type: 'button',
        class: 'btn-ghost btn-sm',
        text: isPaused ? '恢复自动' : '暂停同步',
        onClick: async () => {
          pauseBtn.disabled = true;
          try {
            await apiFetch(`/api/v1/connections/${encodeURIComponent(conn.id)}/schedule`, {
              method: 'PATCH',
              body: JSON.stringify({ status: isPaused ? 'active' : 'paused' }),
            });
            showToast(isPaused ? `已恢复「${conn.sourceLabel || conn.displayName}」自动同步` : `已暂停「${conn.sourceLabel || conn.displayName}」自动同步`);
            await refreshGovernanceData({ full: false });
          } catch (err) {
            if (err.status !== 401) showToast(`切换状态失败: ${err.message}`, { error: true });
          } finally {
            pauseBtn.disabled = false;
          }
        },
      });

  return el('div', { class: 'source-schedule-bar' },
    el('div', { class: 'source-schedule-main' },
      el('span', { class: 'source-schedule-label', text: '定时获取' }),
      select,
    ),
    pauseBtn,
  );
}
