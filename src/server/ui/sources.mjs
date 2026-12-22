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
    hint: '填写要只读同步的邮箱文件夹路径，多个用逗号分隔（例如 INBOX, Sent），不会改变邮件未读状态。',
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
  invalid_dingtalk_name: '请填写钉钉连接名称。',
  invalid_dingtalk_credentials: '请填写有效的钉钉 Client ID (AppKey) 和 Client Secret。',
  invalid_dingtalk_conversations: '会话 ID 格式无效或超出数量上限（最多 100 个）。',
  invalid_dingtalk_api_origin: '请填写合法的 http(s) 钉钉 API 地址。',
  invalid_lookback_days: '首次回溯天数需在 1 到 90 天之间。',
  invalid_wecom_name: '请填写企业微信连接名称。',
  invalid_wecom_credentials: '请填写有效的企业 Corp ID 和存档服务访问令牌。',
  invalid_wecom_sidecar_url: '请填写合法的 http(s) 会话存档服务地址（例如 http://wecom-sidecar:3460）。',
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
    for (const formId of ['mail-connection-form', 'feishu-connection-form', 'dingtalk-connection-form', 'wecom-connection-form', 'webhook-connection-form']) {
      $(formId)?.reset();
    }
    for (const errId of [
      'mail-form-error',
      'feishu-form-error',
      'dingtalk-form-error',
      'wecom-form-error',
      'webhook-form-error',
      'mail-test-status',
      'feishu-test-status',
      'dingtalk-test-status',
      'wecom-test-status',
    ]) {
      const node = $(errId);
      if (node) {
        node.hidden = true;
        node.textContent = '';
        node.classList.remove('is-ok', 'is-error');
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
  const activeTab = ['mail', 'feishu', 'dingtalk', 'wecom', 'webhook'].includes(tab) ? tab : 'mail';
  state.governance.sourceFormTab = activeTab;

  document.querySelectorAll('[data-source-form-tab]').forEach((btn) => {
    const active = btn.dataset.sourceFormTab === activeTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  const forms = {
    mail: $('mail-connection-form'),
    feishu: $('feishu-connection-form'),
    dingtalk: $('dingtalk-connection-form'),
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
        ? '连接飞书'
        : activeTab === 'dingtalk'
          ? '连接钉钉'
          : activeTab === 'wecom'
            ? '连接企业微信'
            : activeTab === 'webhook'
              ? '添加 Webhook'
              : '添加邮箱';
  }

  if (activeTab === 'mail') {
    updateMailFormFields();
    $('mail-driver')?.focus();
  } else if (activeTab === 'feishu') {
    $('feishu-display-name')?.focus();
  } else if (activeTab === 'dingtalk') {
    $('dingtalk-display-name')?.focus();
  } else if (activeTab === 'wecom') {
    $('wecom-display-name')?.focus();
  } else {
    $('webhook-display-name')?.focus();
  }
}

export function updateMailFormFields() {
  const driverSelect = $('mail-driver');
  if (!driverSelect) return;
  const presetKey = driverSelect.value || 'exmail';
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
  const feishuTestStatus = $('feishu-test-status');
  if (feishuTestStatus) {
    feishuTestStatus.hidden = true;
    feishuTestStatus.textContent = '';
    feishuTestStatus.classList.remove('is-ok', 'is-error');
  }
  btn.disabled = true;
  btn.textContent = '拉取中…';
  if (statusEl) {
    statusEl.textContent = '正在验证飞书应用并拉取机器人已加入的群聊…';
    statusEl.hidden = false;
  }

  try {
    const baseUrl = String(form.elements.namedItem('baseUrl')?.value || '').trim();
    const res = await apiFetch('/api/v1/feishu/chats/discover', {
      method: 'POST',
      body: JSON.stringify({ appId, appSecret, ...(baseUrl ? { baseUrl } : {}) }),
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
    btn.textContent = '拉取群列表';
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

export async function submitDingtalkConnection(event, { apiFetch, refreshGovernanceData }) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = new FormData(form);
  const button = $('dingtalk-form-submit');
  const errorBox = $('dingtalk-form-error');
  button.disabled = true;
  errorBox.hidden = true;
  try {
    await apiFetch('/api/v1/source-connections', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'dingtalk',
        displayName: String(data.get('displayName') || '').trim(),
        organizationName: String(data.get('organizationName') || '').trim(),
        conversationIds: String(data.get('conversationIds') || ''),
        realtime: true,
        credential: {
          clientId: String(data.get('clientId') || '').trim(),
          clientSecret: String(data.get('clientSecret') || '').trim(),
        },
      }),
    });
    setSourceFormOpen(false);
    showToast('已保存钉钉，后台将自动建立长连接');
    await refreshGovernanceData({ full: true });
  } catch (error) {
    if (error.status === 401) return;
    errorBox.textContent = SOURCE_FORM_ERRORS[error.payload?.error] || '无法保存钉钉连接，请核对 Client ID 与 Client Secret 后重试。';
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
      createdBox.appendChild(el('strong', { text: 'Webhook 已创建（密钥仅展示这一次，请保存）' }));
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
    showToast('已创建 Webhook，请复制保存密钥');
    await refreshGovernanceData({ full: true });
  } catch (error) {
    if (error.status === 401) return;
    errorBox.textContent = SOURCE_FORM_ERRORS[error.payload?.error] || '创建失败，请检查名称和密钥。';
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

  const isDemo = Boolean(state.sampleData);
  const toggleInput = el('input', {
    type: 'checkbox',
    id: 'global-sync-enabled',
    checked: settings.enabled !== false,
    disabled: isDemo,
  });

  const intervalSelect = el(
    'select',
    {
      id: 'global-sync-interval',
      class: 'source-schedule-select',
      'aria-label': '默认自动获取频率',
      disabled: isDemo || settings.enabled === false,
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
    disabled: isDemo,
    onClick: async () => {
      if (isDemo) return;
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
            ? `已保存自动同步频率（${formatSyncIntervalLabel(defaultIntervalMs)}），后台同步服务将自动生效`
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
      el('span', { class: 'sync-schedule-note', text: '未单独设置的来源默认按此频率同步。' }),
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
  const isDemo = Boolean(state.sampleData);
  if (conn.channel === 'dingtalk') {
    return el('div', { class: 'source-realtime-note' }, 'Stream 长连接实时接收，无需定时拉取。');
  }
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
      disabled: isDemo || conn.status === 'revoked',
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
        disabled: isDemo,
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
      el('span', { class: 'source-schedule-label', text: conn.realtime?.enabled ? '补漏拉取' : '定时获取' }),
      select,
    ),
    pauseBtn,
  );
}

export function createConnectionManageControls(conn, { apiFetch, refreshGovernanceData }) {
  const editPanel = el('div', { class: 'connection-edit-panel', hidden: true });
  const displayName = conn.sourceLabel || conn.displayName || conn.id;
  const isRevoked = conn.status === 'revoked';

  function buildEditForm() {
    clearNode(editPanel);
    const nameInput = el('input', {
      type: 'text',
      value: conn.displayName || '',
      maxlength: '120',
      required: true,
    });

    const isMail = conn.channel === 'email' || Boolean(conn.mail);
    const mailDriver = conn.mail?.driver || conn.scope?.provider || 'imap';
    const isImap = isMail && mailDriver === 'imap';
    const isFeishu = conn.channel === 'feishu';
    const isDingtalk = conn.channel === 'dingtalk';
    const isWecom = conn.channel === 'wecom';
    const isWebhook = conn.channel === 'webhook';

    let scopeInput = null;
    let scopeLabelText = '';
    if (isMail) {
      const existingScopes =
        mailDriver === 'gmail'
          ? (conn.scope?.labelIds || [])
          : (conn.scope?.folders || conn.mail?.scopes?.map((s) => s.key) || []);
      scopeLabelText = mailDriver === 'gmail' ? '同步标签（逗号分隔）' : '同步文件夹（逗号分隔）';
      scopeInput = el('input', {
        type: 'text',
        value: Array.isArray(existingScopes) ? existingScopes.join(', ') : '',
        placeholder: mailDriver === 'gmail' ? 'INBOX, SENT' : 'INBOX, Sent',
      });
    } else if (isFeishu) {
      scopeLabelText = '同步群 Chat ID（逗号或换行分隔，留空同步所有群）';
      scopeInput = el('textarea', {
        rows: '2',
        value: Array.isArray(conn.scope?.chatIds) ? conn.scope.chatIds.join(', ') : '',
        placeholder: 'oc_xxxxxxxx',
      });
    } else if (isDingtalk) {
      scopeLabelText = '允许同步的会话 ID（逗号或换行分隔，留空接收全部授权会话）';
      scopeInput = el('textarea', {
        rows: '2',
        value: Array.isArray(conn.scope?.conversationIds) ? conn.scope.conversationIds.join(', ') : '',
        placeholder: 'cidxxxxxxxx',
      });
    } else if (isWecom) {
      scopeLabelText = '同步群 Room ID（逗号分隔）';
      scopeInput = el('input', {
        type: 'text',
        value: Array.isArray(conn.scope?.approvedRooms) ? conn.scope.approvedRooms.join(', ') : '',
        placeholder: 'wr_xxxxxxxx',
      });
    } else if (isWebhook) {
      scopeLabelText = '默认归属项目名称（可选）';
      scopeInput = el('input', {
        type: 'text',
        value: conn.scope?.defaultProjectName || '',
        maxlength: '120',
        placeholder: '例如 监控告警 / 外部 Agent 汇报',
      });
    }

    const secretInput = el('input', {
      type: 'password',
      autocomplete: 'new-password',
      placeholder: isWebhook
        ? '留空保持原密钥；填入至少 12 位新密钥可立即轮换'
        : isImap
          ? '留空保持原授权码；填入新授权码可更新并重新启用'
          : isFeishu
            ? '留空保持原 App Secret；填入新 Secret 可更新并重新启用'
            : isDingtalk
              ? '留空保持原 Client Secret；填入新 Secret 可更新并重新启用'
              : isWecom
                ? '留空保持原访问令牌'
                : '留空保持原令牌；填入新访问令牌可更新',
    });
    const secretLabel = isWebhook
      ? '轮换 Webhook 密钥（可选）'
      : isImap
        ? '更新授权码 / 专用密码（可选）'
        : isFeishu
          ? '更新 App Secret（可选）'
          : isDingtalk
            ? '更新 Client Secret（可选）'
            : isWecom
              ? '更新存档服务访问令牌（可选）'
              : '更新访问令牌（可选）';

    const feishuPickerBox = el('div', { class: 'feishu-chat-picker', hidden: true });
    const feishuDiscoverBtn = isFeishu
      ? el('button', {
          type: 'button',
          class: 'btn-ghost btn-sm',
          text: '重新拉取飞书群列表',
          onClick: async () => {
            feishuDiscoverBtn.disabled = true;
            try {
              const res = await apiFetch('/api/v1/feishu/chats/discover', {
                method: 'POST',
                body: JSON.stringify({ connectionId: conn.id }),
              });
              clearNode(feishuPickerBox);
              const chats = Array.isArray(res.chats) ? res.chats : [];
              if (!chats.length) {
                feishuPickerBox.appendChild(el('p', { class: 'gov-meta', text: '暂未拉取到机器人所在的群聊。' }));
              } else {
                const currentSet = new Set(
                  String(scopeInput?.value || '')
                    .split(/[\s,，;；]+/)
                    .map((s) => s.trim())
                    .filter(Boolean),
                );
                for (const chat of chats) {
                  const cb = el('input', { type: 'checkbox', value: chat.chatId });
                  if (currentSet.has(chat.chatId)) cb.checked = true;
                  cb.addEventListener('change', () => {
                    const checked = Array.from(feishuPickerBox.querySelectorAll('input[type="checkbox"]:checked')).map((n) => n.value);
                    if (scopeInput) scopeInput.value = checked.join(', ');
                  });
                  feishuPickerBox.appendChild(
                    el('label', { class: 'feishu-chat-option' },
                      cb,
                      el('span', { class: 'feishu-chat-name', text: chat.name || chat.chatId }),
                      el('code', { class: 'feishu-chat-id', text: chat.chatId }),
                    ),
                  );
                }
              }
              feishuPickerBox.hidden = false;
            } catch (err) {
              if (err.status !== 401) showToast(`拉取群列表失败：${err.message}`, { error: true });
            } finally {
              feishuDiscoverBtn.disabled = false;
            }
          },
        })
      : null;

    const saveBtn = el('button', { type: 'submit', class: 'btn-primary btn-sm', text: '保存修改' });
    const cancelBtn = el('button', {
      type: 'button',
      class: 'btn-ghost btn-sm',
      text: '取消',
      onClick: () => { editPanel.hidden = true; },
    });

    const form = el('form', {
      class: 'connection-edit-form',
      onSubmit: async (event) => {
        event.preventDefault();
        saveBtn.disabled = true;
        try {
          const payload = {
            displayName: nameInput.value.trim(),
          };
          if (scopeInput) {
            const rawVal = scopeInput.value.trim();
            if (isMail) {
              const items = rawVal.split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean);
              if (items.length) {
                if (mailDriver === 'gmail') payload.labelIds = items;
                else payload.folders = items;
              }
            } else if (isFeishu) {
              payload.chatIds = rawVal ? rawVal.split(/[\s,，;；]+/).map((s) => s.trim()).filter(Boolean) : [];
            } else if (isDingtalk) {
              payload.conversationIds = rawVal ? rawVal.split(/[\s,，;；]+/).map((s) => s.trim()).filter(Boolean) : [];
            } else if (isWecom) {
              payload.approvedRooms = rawVal ? rawVal.split(/[\s,，;；]+/).map((s) => s.trim()).filter(Boolean) : [];
            } else if (isWebhook) {
              payload.defaultProjectName = rawVal || null;
            }
          }
          const newSecret = secretInput.value.trim();
          if (newSecret) {
            if (isImap) payload.pass = newSecret;
            else if (isFeishu) payload.appSecret = newSecret;
            else if (isDingtalk) payload.clientSecret = newSecret;
            else if (isWecom) payload.sidecarToken = newSecret;
            else if (isWebhook) payload.secret = newSecret;
            else payload.accessToken = newSecret;
            payload.reactivate = true;
          }
          await apiFetch(`/api/v1/connections/${encodeURIComponent(conn.id)}`, {
            method: 'PATCH',
            body: JSON.stringify(payload),
          });
          editPanel.hidden = true;
          showToast(`已更新来源「${payload.displayName || displayName}」`);
          await refreshGovernanceData();
        } catch (err) {
          if (err.status !== 401) showToast(`保存修改失败：${err.message}`, { error: true });
        } finally {
          saveBtn.disabled = false;
        }
      },
    },
    el('label', {}, el('span', { text: '连接名称' }), nameInput),
    scopeInput ? el('label', {}, el('span', { text: scopeLabelText }), scopeInput) : null,
    feishuDiscoverBtn ? el('div', { class: 'connection-edit-extra' }, feishuDiscoverBtn, feishuPickerBox) : null,
    el('label', {}, el('span', { text: secretLabel }), secretInput),
    el('div', { class: 'connection-edit-actions' }, saveBtn, cancelBtn),
    );
    editPanel.appendChild(form);
  }

  const isDemo = Boolean(state.sampleData);
  const editBtn = el('button', {
    type: 'button',
    class: 'btn-ghost btn-sm',
    text: '编辑',
    disabled: isDemo,
    onClick: () => {
      if (isDemo) return;
      if (editPanel.hidden) {
        buildEditForm();
        editPanel.hidden = false;
      } else {
        editPanel.hidden = true;
      }
    },
  });

  const revokeBtn = isRevoked
    ? null
    : el('button', {
        type: 'button',
        class: 'btn-ghost btn-sm',
        text: '撤权',
        disabled: isDemo,
        onClick: async () => {
          if (isDemo) return;
          if (!window.confirm(`确认撤权停用「${displayName}」？撤权后将立即停止同步并隐藏受限原文，之后可通过「编辑」重新填入凭证恢复。`)) {
            return;
          }
          revokeBtn.disabled = true;
          try {
            await apiFetch(`/api/v1/connections/${encodeURIComponent(conn.id)}/revoke`, {
              method: 'POST',
              body: '{}',
            });
            showToast(`已撤权停用「${displayName}」`);
            await refreshGovernanceData();
          } catch (err) {
            if (err.status !== 401) showToast(`撤权失败：${err.message}`, { error: true });
          } finally {
            revokeBtn.disabled = false;
          }
        },
      });

  const deleteBtn = el('button', {
    type: 'button',
    class: 'btn-ghost btn-sm is-danger',
    text: '删除',
    disabled: isDemo,
    onClick: async () => {
      if (isDemo) return;
      if (!window.confirm(`确认删除来源「${displayName}」？本地保存的加密凭证将被立即清除，无法撤销。`)) {
        return;
      }
      deleteBtn.disabled = true;
      try {
        await apiFetch(`/api/v1/connections/${encodeURIComponent(conn.id)}`, {
          method: 'DELETE',
        });
        showToast(`已删除来源「${displayName}」`);
        await refreshGovernanceData();
      } catch (err) {
        if (err.status !== 401) showToast(`删除失败：${err.message}`, { error: true });
      } finally {
        deleteBtn.disabled = false;
      }
    },
  });

  return {
    buttons: [editBtn, revokeBtn, deleteBtn].filter(Boolean),
    editPanel,
  };
}

export async function testDraftSourceConnection(kind, { apiFetch }) {
  const formId =
    kind === 'feishu'
      ? 'feishu-connection-form'
      : kind === 'dingtalk'
        ? 'dingtalk-connection-form'
        : kind === 'wecom'
          ? 'wecom-connection-form'
          : 'mail-connection-form';
  const statusId = `${kind}-test-status`;
  const errorId = `${kind}-form-error`;
  const btnId = `${kind}-test-btn`;
  const form = $(formId);
  const statusEl = $(statusId);
  const errorBox = $(errorId);
  const btn = $(btnId);
  if (!form || !statusEl) return;

  if (errorBox) {
    errorBox.hidden = true;
    errorBox.textContent = '';
  }

  const data = new FormData(form);
  const payload = { kind };
  for (const [k, v] of data.entries()) {
    if (typeof v === 'string' && v.trim()) payload[k] = v.trim();
  }

  const missingMsg = (() => {
    if (kind === 'feishu' && (!payload.appId || !payload.appSecret)) {
      return '请先填写飞书 App ID 和 App Secret。';
    }
    if (kind === 'dingtalk' && (!payload.clientId || !payload.clientSecret)) {
      return '请先填写钉钉 Client ID 和 Client Secret。';
    }
    if (kind === 'wecom' && (!payload.corpId || !payload.sidecarUrl || !payload.sidecarToken)) {
      return '请先填写企业 Corp ID、存档服务地址和令牌。';
    }
    if (kind === 'mail') {
      const preset = MAIL_PRESETS[payload.driver] || MAIL_PRESETS.imap;
      if (preset.driver === 'imap' && (!payload.host || !payload.user || !payload.pass)) {
        return '请先填写 IMAP 服务器、邮箱账号和授权码。';
      }
      if (preset.driver !== 'imap' && !payload.accessToken && !(payload.refreshToken && payload.clientId && payload.clientSecret)) {
        return '请先填写访问令牌，或完整的刷新令牌与应用凭证。';
      }
    }
    return '';
  })();
  if (missingMsg) {
    statusEl.hidden = false;
    statusEl.classList.remove('is-ok');
    statusEl.classList.add('is-error');
    statusEl.textContent = missingMsg;
    return;
  }

  statusEl.hidden = false;
  statusEl.classList.remove('is-ok', 'is-error');
  statusEl.textContent = '正在测试连通性，请稍候…';
  if (btn) btn.disabled = true;

  try {
    const res = await apiFetch('/api/v1/connections/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    statusEl.classList.add('is-ok');
    statusEl.textContent = res.message || '连接测试通过，可以保存。';
  } catch (err) {
    if (err.status === 401) {
      statusEl.hidden = true;
      statusEl.textContent = '';
      return;
    }
    statusEl.classList.add('is-error');
    statusEl.textContent = err?.payload?.message || err.message || '连接测试失败，请核对填写的配置。';
  } finally {
    if (btn) btn.disabled = false;
  }
}

export function renderWebhookConnectionCard(conn, { apiFetch, refreshGovernanceData, formatLocalTime }) {
  const isRevoked = conn.status === 'revoked';
  const displayName = conn.sourceLabel || conn.displayName || conn.id;
  const endpointUrl = `${window.location.origin}${conn.webhookPath || `/api/v1/webhooks/${encodeURIComponent(conn.id)}/ingest`}`;
  const manage = createConnectionManageControls(conn, { apiFetch, refreshGovernanceData });

  const copyBtn = el('button', {
    type: 'button',
    class: 'btn-ghost btn-sm',
    text: '复制地址',
    onClick: async () => {
      try {
        await navigator.clipboard.writeText(endpointUrl);
        showToast('已复制 Webhook 推送地址');
      } catch {
        showToast('请手动选中并复制上方推送地址');
      }
    },
  });

  const isDemo = Boolean(state.sampleData);
  const testBtn = el('button', {
    type: 'button',
    class: 'btn-secondary btn-sm',
    text: '发送测试推送',
    disabled: isDemo || isRevoked,
    onClick: async () => {
      testBtn.disabled = true;
      try {
        const res = await apiFetch(`/api/v1/webhooks/${encodeURIComponent(conn.id)}/test`, {
          method: 'POST',
          body: '{}',
        });
        showToast(`测试消息已推送并入队（${res.insertedCount || 1} 条），稍后可在「我的简报」查看`);
        await refreshGovernanceData();
      } catch (err) {
        if (err.status !== 401) showToast(`测试推送失败：${err.message}`, { error: true });
      } finally {
        testBtn.disabled = isDemo || isRevoked;
      }
    },
  });

  const badge = isRevoked
    ? { label: '已撤权', tone: 'tone-error' }
    : (conn.sourceCount || 0) > 0
      ? { label: '接收正常', tone: 'tone-green' }
      : { label: '等待推送', tone: 'tone-neutral' };

  return el('article', { class: `source-card source-card-compact webhook-source-card${isRevoked ? ' has-attention' : ''}` },
    el('div', { class: 'source-card-head' },
      el('div', { class: 'source-identity' },
        el('span', { class: 'source-mark', 'aria-hidden': 'true', text: 'HOOK' }),
        el('div', { class: 'source-title' },
          el('h4', { text: displayName }),
          el('p', {
            text: conn.scope?.defaultProjectName
              ? `Webhook · 默认项目：${conn.scope.defaultProjectName}`
              : '接收外部脚本或 Agent 推送',
          }),
        ),
      ),
      el('span', { class: `status-badge ${badge.tone}`, text: badge.label }),
    ),
    el('div', { class: 'source-facts' },
      el('span', { text: `已接收 ${conn.sourceCount || 0} 条` }),
      el('span', { text: conn.lastSyncedAt ? `最近接收 ${formatLocalTime(conn.lastSyncedAt)}` : '尚未收到推送' }),
      el('span', { text: '无需定时拉取' }),
    ),
    el('div', { class: 'webhook-endpoint-bar' },
      el('span', { class: 'webhook-endpoint-label', text: 'POST' }),
      el('code', { class: 'webhook-endpoint-url', text: endpointUrl, title: endpointUrl }),
      copyBtn,
    ),
    manage.editPanel,
    el('div', { class: 'source-card-footer' },
      el('span', { class: 'source-timestamp', text: '推送型来源（需携带 X-BriefDesk-Webhook-Secret）' }),
      el('div', { class: 'source-actions' },
        ...manage.buttons,
        testBtn,
      ),
    ),
  );
}
