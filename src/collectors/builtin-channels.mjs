/**
 * Self-registration of all built-in BriefDesk channels into `defaultChannelRegistry`.
 *
 * Adding a new platform (collector / realtime stream / preflight probe / notifier) only
 * requires registering its descriptor here (or calling `registerChannel()` in its own module).
 */

import { defaultChannelRegistry } from './channel-registry.mjs';
import { createDingTalkCollector } from './dingtalk-collector.mjs';
import { createFeishuCollector } from './feishu-collector.mjs';
import { createGmailCollector } from './gmail-collector.mjs';
import { createImapCollector } from './imap-collector.mjs';
import { createMsGraphCollector } from './msgraph-collector.mjs';
import {
  normalizeDingtalkRegistration,
  normalizeFeishuRegistration,
  normalizeWebhookRegistration,
  normalizeWecomRegistration,
} from './source-connections.mjs';
import { createWecomCollector } from './wecom-collector.mjs';
import { createDingTalkNotifier } from '../notify/dingtalk-notifier.mjs';
import { createFeishuNotifier } from '../notify/feishu-notifier.mjs';

function requiredKey(missing, key, value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    missing.push(key);
  }
}

export function normalizeFeishuChats(spec) {
  const rawChats = spec.chats || spec.scope?.chats || null;
  const knownNames =
    (spec.scope?.chatNames && typeof spec.scope.chatNames === 'object' && spec.scope.chatNames) ||
    (spec.chatNames && typeof spec.chatNames === 'object' && spec.chatNames) ||
    {};
  const knownModes =
    (spec.scope?.chatModes && typeof spec.scope.chatModes === 'object' && spec.scope.chatModes) ||
    (spec.chatModes && typeof spec.chatModes === 'object' && spec.chatModes) ||
    {};
  if (rawChats) {
    if (Array.isArray(rawChats)) {
      return rawChats.map((chat) => {
        const chatId = chat?.chatId || chat?.id;
        return chat && typeof chat === 'object'
          ? {
              ...chat,
              displayName: chat.displayName || chat.name || knownNames[chatId] || null,
              chatMode: chat.chatMode || chat.chat_mode || chat.mode || knownModes[chatId] || null,
            }
          : chat;
      });
    }
    if (typeof rawChats === 'object') {
      return Object.fromEntries(
        Object.entries(rawChats).map(([chatId, chat]) => [
          chatId,
          chat && typeof chat === 'object'
            ? {
                ...chat,
                displayName: chat.displayName || chat.name || knownNames[chatId] || null,
                chatMode: chat.chatMode || chat.chat_mode || chat.mode || knownModes[chatId] || null,
              }
            : chat,
        ]),
      );
    }
    return rawChats;
  }

  const chatIds =
    spec.chatIds ||
    spec.scope?.chatIds ||
    (spec.chatId ? [spec.chatId] : spec.scope?.chatId ? [spec.scope.chatId] : []);

  const map = {};
  for (const chatId of chatIds) {
    if (!chatId) continue;
    map[chatId] = {
      connectionId: spec.id,
      tenantKey: spec.tenantKey || '',
      displayName: knownNames[chatId] || null,
      chatMode: knownModes[chatId] || null,
      projectId: spec.projectId || spec.scope?.projectId || null,
      projectName: spec.projectName || spec.scope?.projectName || null,
      sinceMs: spec.sinceMs ?? spec.scope?.sinceMs ?? 0,
      lookbackDays: spec.lookbackDays ?? spec.scope?.lookbackDays ?? 7,
      allowedScope: spec.allowedScope || spec.scope?.allowedScope || 'default',
    };
  }
  return map;
}

function resolveDefaultInstanceBaseUrl(env = process.env) {
  return (
    env.BRIEFDESK_INSTANCE_URL ||
    `http://${env.BRIEFDESK_HOST === '0.0.0.0' ? '127.0.0.1' : env.BRIEFDESK_HOST || '127.0.0.1'}:${env.BRIEFDESK_PORT || 3456}`
  );
}

export function registerBuiltinChannels(registry = defaultChannelRegistry) {
  registry.register({
    id: 'feishu',
    label: '飞书',
    mark: '飞',
    aliases: ['lark'],
    providerTokens: ['feishu', 'lark', 'feishu_app', 'feishu_oauth'],
    supportsPolling: true,
    supportsRealtime: true,
    realtimeDefault: true,
    supportsNotify: true,
    normalizeRegistration: normalizeFeishuRegistration,
    missingConfig(spec, credData) {
      const missing = [];
      const hasToken = Boolean(credData?.accessToken || credData?.tenantAccessToken || credData?.token);
      if (!hasToken) {
        requiredKey(missing, 'appId', credData?.appId || spec?.appId);
        requiredKey(missing, 'appSecret', credData?.appSecret || spec?.appSecret);
      }
      return missing;
    },
    missingRealtimeConfig(spec, credData) {
      const missing = [];
      requiredKey(missing, 'appId', credData?.appId || spec?.appId);
      requiredKey(missing, 'appSecret', credData?.appSecret || spec?.appSecret);
      return missing;
    },
    missingNotifyEnv(env = process.env) {
      const missing = [];
      requiredKey(missing, 'BRIEFDESK_NOTIFY_FEISHU_APP_ID', env.BRIEFDESK_NOTIFY_FEISHU_APP_ID);
      requiredKey(missing, 'BRIEFDESK_NOTIFY_FEISHU_APP_SECRET', env.BRIEFDESK_NOTIFY_FEISHU_APP_SECRET);
      return missing;
    },
    validateCredentialShape(data) {
      const hasApp = Boolean(data?.appId && data?.appSecret);
      const hasToken = Boolean(data?.accessToken || data?.tenantAccessToken || data?.token);
      if (!hasApp && !hasToken) {
        return {
          ok: false,
          error: 'credential_incomplete',
          message: '飞书连接缺少 appId/appSecret 或访问令牌。',
          credentialStatus: 'invalid',
        };
      }
      return { ok: true, details: { mode: 'credential_validation', channel: 'feishu' } };
    },
    buildCollector({ store, spec, credData, now }) {
      const chats = normalizeFeishuChats(spec);
      return createFeishuCollector({
        store,
        client: spec.client || null,
        appId: credData?.appId || spec.appId || null,
        appSecret: credData?.appSecret || spec.appSecret || null,
        baseUrl: credData?.baseUrl || spec.baseUrl || undefined,
        chats,
        overlapMs: spec.overlapMs,
        resolveUserProfile: spec.resolveUserProfile || null,
        autoFetchUserInfo: spec.autoFetchUserInfo ?? false,
        wsClientFactory: spec.wsClientFactory || null,
        now,
      });
    },
    buildNotifier({ store, env = process.env, fetchRequest = fetch }) {
      return createFeishuNotifier({
        store,
        appId: env.BRIEFDESK_NOTIFY_FEISHU_APP_ID,
        appSecret: env.BRIEFDESK_NOTIFY_FEISHU_APP_SECRET,
        approvedOpenIds: env.BRIEFDESK_NOTIFY_APPROVED_OPEN_IDS || null,
        defaultRecipientOpenId: env.BRIEFDESK_NOTIFY_DEFAULT_OPEN_ID || null,
        allowedScopes: env.BRIEFDESK_NOTIFY_ALLOWED_SCOPES || null,
        allowedConnectionIds: env.BRIEFDESK_NOTIFY_ALLOWED_CONNECTIONS || null,
        ...(env.BRIEFDESK_NOTIFY_FEISHU_API_ORIGIN ? { apiOrigin: env.BRIEFDESK_NOTIFY_FEISHU_API_ORIGIN } : {}),
        instanceBaseUrl: resolveDefaultInstanceBaseUrl(env),
        fetchRequest,
      });
    },
  });

  registry.register({
    id: 'dingtalk',
    label: '钉钉',
    mark: '钉',
    aliases: ['dingding', 'dt'],
    providerTokens: ['dingtalk', 'dingding', 'dingtalk_stream', 'dingtalk_app'],
    supportsPolling: true,
    supportsRealtime: true,
    realtimeDefault: true,
    supportsNotify: true,
    normalizeRegistration: normalizeDingtalkRegistration,
    missingConfig(spec, credData) {
      const missing = [];
      requiredKey(missing, 'clientId', credData?.clientId || spec?.clientId);
      requiredKey(missing, 'clientSecret', credData?.clientSecret || spec?.clientSecret);
      return missing;
    },
    missingRealtimeConfig(spec, credData) {
      const missing = [];
      requiredKey(missing, 'clientId', credData?.clientId || spec?.clientId);
      requiredKey(missing, 'clientSecret', credData?.clientSecret || spec?.clientSecret);
      return missing;
    },
    missingNotifyEnv(env = process.env) {
      const missing = [];
      requiredKey(missing, 'BRIEFDESK_NOTIFY_DINGTALK_CLIENT_ID', env.BRIEFDESK_NOTIFY_DINGTALK_CLIENT_ID);
      requiredKey(missing, 'BRIEFDESK_NOTIFY_DINGTALK_CLIENT_SECRET', env.BRIEFDESK_NOTIFY_DINGTALK_CLIENT_SECRET);
      return missing;
    },
    validateCredentialShape(data) {
      const hasClient = Boolean((data?.clientId || data?.appKey) && (data?.clientSecret || data?.appSecret));
      if (!hasClient) {
        return {
          ok: false,
          error: 'credential_incomplete',
          message: '钉钉连接缺少 Client ID (AppKey) 或 Client Secret (AppSecret)。',
          credentialStatus: 'invalid',
        };
      }
      return {
        ok: true,
        details: {
          mode: 'dingtalk_stream_validation',
          channel: 'dingtalk',
        },
      };
    },
    buildCollector({ store, spec, credData, fetchRequest, sleep, now }) {
      return createDingTalkCollector({
        store,
        connectionConfig: {
          ...spec,
          auth: credData || spec.auth || {},
        },
        client: spec.client || null,
        streamFactory: spec.streamFactory || null,
        fetchRequest: spec.fetchRequest || fetchRequest,
        WebSocketImpl: spec.WebSocketImpl || globalThis.WebSocket,
        sleep: spec.sleep || sleep,
        now,
      });
    },
    buildNotifier({ store, env = process.env, fetchRequest = fetch }) {
      return createDingTalkNotifier({
        store,
        clientId: env.BRIEFDESK_NOTIFY_DINGTALK_CLIENT_ID,
        clientSecret: env.BRIEFDESK_NOTIFY_DINGTALK_CLIENT_SECRET,
        robotCode: env.BRIEFDESK_NOTIFY_DINGTALK_ROBOT_CODE || env.BRIEFDESK_NOTIFY_DINGTALK_CLIENT_ID,
        approvedUserIds: env.BRIEFDESK_NOTIFY_DINGTALK_APPROVED_USER_IDS || null,
        defaultRecipientUserId: env.BRIEFDESK_NOTIFY_DINGTALK_DEFAULT_USER_ID || null,
        allowedScopes: env.BRIEFDESK_NOTIFY_ALLOWED_SCOPES || null,
        allowedConnectionIds: env.BRIEFDESK_NOTIFY_ALLOWED_CONNECTIONS || null,
        ...(env.BRIEFDESK_NOTIFY_DINGTALK_API_ORIGIN ? { apiOrigin: env.BRIEFDESK_NOTIFY_DINGTALK_API_ORIGIN } : {}),
        instanceBaseUrl: resolveDefaultInstanceBaseUrl(env),
        fetchRequest,
      });
    },
  });

  registry.register({
    id: 'email',
    label: '邮件',
    mark: '邮',
    aliases: ['imap'],
    providerTokens: ['imap', 'email_imap', 'imap_password'],
    supportsPolling: true,
    supportsRealtime: false,
    missingConfig(spec, credData) {
      const missing = [];
      const imapCfg = credData?.imap || (credData?.host ? credData : null) || spec?.imap || spec?.scope?.imap || {};
      const auth = imapCfg.auth || credData?.auth || imapCfg;
      requiredKey(missing, 'host', imapCfg.host);
      requiredKey(missing, 'user', auth.user);
      requiredKey(missing, 'pass', auth.pass || auth.password);
      return missing;
    },
    validateCredentialShape(data) {
      const imapAuth = data?.imap?.auth || data?.auth || data;
      const hasUserPass = Boolean(imapAuth?.user && (imapAuth?.pass || imapAuth?.password));
      const hasToken = Boolean(data?.accessToken || data?.refreshToken || data?.token);
      if (!hasUserPass && !hasToken) {
        return {
          ok: false,
          error: 'credential_incomplete',
          message: '邮箱连接缺少认证用户名/授权码或 OAuth 令牌。',
          credentialStatus: 'invalid',
        };
      }
      return { ok: true, details: { mode: 'credential_validation', channel: 'email' } };
    },
    buildCollector({ store, spec, credData, now }) {
      const imapCfg =
        credData?.imap ||
        (credData?.host ? credData : null) ||
        spec.imap ||
        spec.scope?.imap ||
        {};
      const folders = spec.folders || spec.scope?.folders || ['INBOX'];
      return createImapCollector({
        store,
        connectionConfig: {
          ...spec,
          folders,
          imap: imapCfg,
        },
        clientFactory: spec.clientFactory || null,
        now,
      });
    },
  });

  registry.register({
    id: 'msgraph',
    label: 'M365',
    mark: 'M',
    aliases: ['outlook', 'microsoft365'],
    providerTokens: [
      'msgraph',
      'graph',
      'microsoft',
      'microsoft_graph',
      'microsoft365',
      'm365',
      'office365',
      'outlook',
      'azure',
      'azure_ad',
      'entra',
      'msgraph_oauth',
      'graph_oauth',
      'microsoft_oauth',
    ],
    supportsPolling: true,
    supportsRealtime: false,
    missingConfig(spec, credData) {
      const missing = [];
      const auth = credData || spec?.auth || spec?.oauth || {};
      const hasToken = Boolean(auth.accessToken || auth.refreshToken || auth.token);
      if (!hasToken) {
        requiredKey(missing, 'accessToken|refreshToken', '');
      }
      return missing;
    },
    validateCredentialShape(data) {
      const imapAuth = data?.imap?.auth || data?.auth || data;
      const hasUserPass = Boolean(imapAuth?.user && (imapAuth?.pass || imapAuth?.password));
      const hasToken = Boolean(data?.accessToken || data?.refreshToken || data?.token);
      if (!hasUserPass && !hasToken) {
        return {
          ok: false,
          error: 'credential_incomplete',
          message: '邮箱连接缺少认证用户名/授权码或 OAuth 令牌。',
          credentialStatus: 'invalid',
        };
      }
      return { ok: true, details: { mode: 'credential_validation', channel: 'msgraph' } };
    },
    buildCollector({ store, spec, credData, fetchRequest, sleep, now }) {
      const folders = spec.folders || spec.scope?.folders || ['Inbox'];
      const auth = credData || spec.auth || spec.oauth || {};
      return createMsGraphCollector({
        store,
        connectionConfig: {
          ...spec,
          folders,
          auth,
        },
        fetchRequest: spec.fetchRequest || fetchRequest,
        sleep: spec.sleep || sleep,
        now,
        fetchMime: spec.fetchMime ?? true,
        fetchAttachments: spec.fetchAttachments ?? true,
      });
    },
  });

  registry.register({
    id: 'gmail',
    label: 'Gmail',
    mark: 'G',
    aliases: ['google'],
    providerTokens: ['gmail', 'google', 'google_workspace', 'gmail_oauth', 'google_oauth'],
    supportsPolling: true,
    supportsRealtime: false,
    missingConfig(spec, credData) {
      const missing = [];
      const oauth = credData?.oauth || credData?.gmail || credData?.auth || credData || spec?.auth || spec?.oauth || {};
      const hasAccess = Boolean(oauth?.accessToken || oauth?.access_token);
      const hasRefreshBundle = Boolean(
        (oauth?.refreshToken || oauth?.refresh_token) &&
          (oauth?.clientId || oauth?.client_id) &&
          (oauth?.clientSecret || oauth?.client_secret),
      );
      if (!hasAccess && !hasRefreshBundle) {
        requiredKey(missing, 'accessToken|(refreshToken+clientId+clientSecret)', '');
      }
      return missing;
    },
    validateCredentialShape(data) {
      const oauth = data?.oauth || data?.gmail || data?.auth || data;
      const hasAccessToken = Boolean(oauth?.accessToken || oauth?.access_token);
      const hasRefreshToken = Boolean(oauth?.refreshToken || oauth?.refresh_token);
      const hasClientId = Boolean(oauth?.clientId || oauth?.client_id);
      const hasClientSecret = Boolean(oauth?.clientSecret || oauth?.client_secret);
      const hasRefreshBundle = hasRefreshToken && hasClientId && hasClientSecret;
      if (!hasAccessToken && !hasRefreshBundle) {
        return {
          ok: false,
          error: 'credential_incomplete',
          message: 'Gmail 连接缺少 OAuth accessToken 或 refreshToken + clientId/clientSecret。',
          credentialStatus: 'invalid',
        };
      }
      return {
        ok: true,
        details: {
          mode: 'gmail_oauth_validation',
          channel: 'gmail',
          accessConfigured: hasAccessToken,
          refreshConfigured: hasRefreshToken,
          clientConfigured: hasClientId && hasClientSecret,
        },
      };
    },
    buildCollector({ store, spec, credData, fetchRequest, sleep, now }) {
      const labelIds = spec.labelIds || spec.scope?.labelIds || ['INBOX'];
      const auth = credData || spec.auth || spec.oauth || {};
      return createGmailCollector({
        store,
        connectionConfig: {
          ...spec,
          labelIds,
          auth,
        },
        fetchRequest: spec.fetchRequest || fetchRequest,
        sleep: spec.sleep || sleep,
        now,
        ...(spec.maxRetries !== undefined ? { maxRetries: spec.maxRetries } : {}),
        ...(spec.baseRetryMs !== undefined ? { baseRetryMs: spec.baseRetryMs } : {}),
        ...(spec.maxRetryMs !== undefined ? { maxRetryMs: spec.maxRetryMs } : {}),
        ...(spec.requestTimeoutMs !== undefined ? { requestTimeoutMs: spec.requestTimeoutMs } : {}),
        ...(spec.tokenRefreshSkewMs !== undefined ? { tokenRefreshSkewMs: spec.tokenRefreshSkewMs } : {}),
      });
    },
  });

  registry.register({
    id: 'wecom',
    label: '企微',
    mark: '企',
    aliases: ['wxwork'],
    providerTokens: ['wecom', 'wxwork', 'wecom_app', 'wecom_sidecar'],
    supportsPolling: true,
    supportsRealtime: false,
    normalizeRegistration: normalizeWecomRegistration,
    missingConfig(spec, credData) {
      const missing = [];
      const hasCorp = Boolean(credData?.corpId && (credData?.corpSecret || credData?.archiveSecret || credData?.secret));
      const hasSidecar = Boolean(credData?.sidecarUrl && credData?.sidecarToken);
      const hasToken = Boolean(credData?.accessToken || credData?.token || credData?.sidecarToken);
      if (!hasCorp && !hasSidecar && !hasToken) {
        requiredKey(missing, 'corpId', credData?.corpId);
        requiredKey(missing, 'sidecarUrl', credData?.sidecarUrl);
        requiredKey(missing, 'sidecarToken', credData?.sidecarToken);
      }
      return missing;
    },
    validateCredentialShape(data) {
      const hasCorp = Boolean(data?.corpId && (data?.corpSecret || data?.archiveSecret || data?.secret));
      const hasToken = Boolean(data?.accessToken || data?.token || data?.sidecarToken);
      if (!hasCorp && !hasToken) {
        return {
          ok: false,
          error: 'credential_incomplete',
          message: '企业微信连接缺少 corpId/密钥或访问令牌。',
          credentialStatus: 'invalid',
        };
      }
      return { ok: true, details: { mode: 'credential_validation', channel: 'wecom' } };
    },
    buildCollector({ store, spec, credData, fetchRequest, sleep, now }) {
      return createWecomCollector({
        store,
        connectionConfig: {
          ...spec,
          auth: credData || spec.auth || spec.wecom || {},
        },
        client: spec.client || null,
        fetchSeqMessages: spec.fetchSeqMessages || null,
        getExternalContact: spec.getExternalContact || null,
        getInternalUser: spec.getInternalUser || null,
        fetchRequest: spec.fetchRequest || fetchRequest,
        sleep: spec.sleep || sleep,
        now,
      });
    },
  });

  registry.register({
    id: 'webhook',
    label: 'Agent / Webhook',
    mark: 'HOOK',
    aliases: ['push'],
    providerTokens: ['webhook', 'webhook_secret'],
    supportsPolling: false,
    supportsRealtime: false,
    normalizeRegistration: normalizeWebhookRegistration,
    missingConfig(spec, credData) {
      const missing = [];
      requiredKey(missing, 'webhookSecret', credData?.webhookSecret || credData?.secret);
      return missing;
    },
    validateCredentialShape(data) {
      const secret = String(data?.webhookSecret || data?.secret || '').trim();
      if (!secret) {
        return {
          ok: false,
          error: 'credential_incomplete',
          message: 'Webhook 连接缺少签名密钥。',
          credentialStatus: 'invalid',
        };
      }
      return { ok: true, details: { mode: 'credential_validation', channel: 'webhook' } };
    },
  });

  return registry;
}

// Auto-register built-in channels on module load (self-registry pattern).
registerBuiltinChannels(defaultChannelRegistry);
