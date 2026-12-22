import { randomBytes } from 'node:crypto';
import { normalizeSyncIntervalMs } from '../db/sync-settings.mjs';

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function hasControlChars(value) {
  return /[\u0000-\u001f\u007f]/u.test(value);
}

function parseIdList(input, { max = 50, errorCode = 'invalid_id_list' } = {}) {
  if (input === undefined || input === null || input === '') return [];
  const rawList = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\n,，;；]+/)
      : null;
  if (!rawList) throw new Error(errorCode);
  const cleaned = [];
  for (const item of rawList) {
    if (typeof item !== 'string') throw new Error(errorCode);
    const val = item.trim();
    if (!val) continue;
    if (val.length > 200 || hasControlChars(val)) throw new Error(errorCode);
    if (!cleaned.includes(val)) cleaned.push(val);
  }
  if (cleaned.length > max) throw new Error(errorCode);
  return cleaned;
}

function normalizeHttpEndpoint(raw, { required = false, errorCode = 'invalid_url' } = {}) {
  const value = cleanString(raw);
  if (!value) {
    if (required) throw new Error(errorCode);
    return '';
  }
  if (value.length > 512 || hasControlChars(value)) throw new Error(errorCode);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(errorCode);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(errorCode);
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    throw new Error(errorCode);
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function normalizeFeishuRegistration(input = {}) {
  const displayName = cleanString(input?.displayName);
  if (!displayName || displayName.length > 120 || hasControlChars(displayName)) {
    throw new Error('invalid_feishu_name');
  }
  const auth = input?.credential && typeof input.credential === 'object' ? input.credential : input;
  const appId = cleanString(auth?.appId);
  const appSecret = cleanString(auth?.appSecret);
  if (!appId || appId.length > 128 || hasControlChars(appId) || !appSecret || appSecret.length > 256 || hasControlChars(appSecret)) {
    throw new Error('invalid_feishu_credentials');
  }
  const baseUrl = normalizeHttpEndpoint(auth?.baseUrl, { required: false, errorCode: 'invalid_feishu_base_url' });
  const chatIds = parseIdList(input?.chatIds ?? input?.scope?.chatIds, {
    max: 50,
    errorCode: 'invalid_feishu_chats',
  });
  const organizationName = cleanString(input?.organizationName ?? input?.scope?.organizationName);
  if (organizationName.length > 120 || hasControlChars(organizationName)) {
    throw new Error('invalid_organization_name');
  }
  let lookbackDays = 7;
  if (input?.lookbackDays !== undefined && input.lookbackDays !== null && input.lookbackDays !== '') {
    const parsedDays = Number(input.lookbackDays);
    if (!Number.isInteger(parsedDays) || parsedDays < 1 || parsedDays > 90) {
      throw new Error('invalid_lookback_days');
    }
    lookbackDays = parsedDays;
  }
  const realtime =
    input?.realtime !== undefined
      ? Boolean(input.realtime)
      : input?.scope?.realtime !== undefined
        ? Boolean(input.scope.realtime)
        : true;
  const syncIntervalMs =
    input?.syncIntervalMs !== undefined
      ? normalizeSyncIntervalMs(input.syncIntervalMs, { allowNull: true })
      : null;

  const scope = {
    provider: 'feishu',
    chatIds,
    lookbackDays,
    realtime,
    ...(organizationName ? { organizationName } : {}),
    ...(syncIntervalMs !== null ? { syncIntervalMs } : {}),
  };

  const credential = {
    kind: 'feishu_app',
    appId,
    appSecret,
    ...(baseUrl ? { baseUrl } : {}),
  };

  return {
    channel: 'feishu',
    displayName,
    scope,
    credential,
  };
}

export function normalizeWecomRegistration(input = {}) {
  const displayName = cleanString(input?.displayName);
  if (!displayName || displayName.length > 120 || hasControlChars(displayName)) {
    throw new Error('invalid_wecom_name');
  }
  const auth = input?.credential && typeof input.credential === 'object' ? input.credential : input;
  const corpId = cleanString(auth?.corpId);
  const sidecarUrl = normalizeHttpEndpoint(auth?.sidecarUrl, {
    required: true,
    errorCode: 'invalid_wecom_sidecar_url',
  });
  const sidecarToken = cleanString(auth?.sidecarToken);
  const corpSecret = cleanString(auth?.corpSecret);

  if (!corpId || corpId.length > 128 || /\s/.test(corpId) || hasControlChars(corpId)) {
    throw new Error('invalid_wecom_credentials');
  }
  if (!sidecarToken || sidecarToken.length > 512 || hasControlChars(sidecarToken)) {
    throw new Error('invalid_wecom_credentials');
  }
  if (corpSecret && (corpSecret.length > 256 || hasControlChars(corpSecret))) {
    throw new Error('invalid_wecom_credentials');
  }

  const approvedRooms = parseIdList(input?.approvedRooms ?? input?.rooms ?? input?.scope?.approvedRooms, {
    max: 100,
    errorCode: 'invalid_wecom_rooms',
  });
  const organizationName = cleanString(input?.organizationName ?? input?.scope?.organizationName);
  if (organizationName.length > 120 || hasControlChars(organizationName)) {
    throw new Error('invalid_organization_name');
  }
  const syncIntervalMs =
    input?.syncIntervalMs !== undefined
      ? normalizeSyncIntervalMs(input.syncIntervalMs, { allowNull: true })
      : null;

  const scope = {
    provider: 'wecom',
    ...(approvedRooms.length ? { approvedRooms } : {}),
    ...(organizationName ? { organizationName } : {}),
    ...(syncIntervalMs !== null ? { syncIntervalMs } : {}),
  };

  const credential = {
    kind: 'wecom_sidecar',
    corpId,
    sidecarUrl,
    sidecarToken,
    ...(corpSecret ? { corpSecret } : {}),
  };

  return {
    channel: 'wecom',
    displayName,
    scope,
    credential,
  };
}

export function normalizeWebhookRegistration(input = {}) {
  const displayName = cleanString(input?.displayName);
  if (!displayName || displayName.length > 120 || hasControlChars(displayName)) {
    throw new Error('invalid_webhook_name');
  }
  const organizationName = cleanString(input?.organizationName ?? input?.scope?.organizationName);
  if (organizationName.length > 120 || hasControlChars(organizationName)) {
    throw new Error('invalid_organization_name');
  }
  const defaultProjectName = cleanString(input?.defaultProjectName ?? input?.scope?.defaultProjectName);
  if (defaultProjectName.length > 120 || hasControlChars(defaultProjectName)) {
    throw new Error('invalid_project_name');
  }

  const auth = input?.credential && typeof input.credential === 'object' ? input.credential : input;
  const suppliedSecret = cleanString(auth?.webhookSecret ?? auth?.secret);
  if (suppliedSecret && (suppliedSecret.length < 12 || suppliedSecret.length > 256 || hasControlChars(suppliedSecret))) {
    throw new Error('invalid_webhook_secret');
  }
  const webhookSecret = suppliedSecret || `bdwh_${randomBytes(24).toString('hex')}`;

  const scope = {
    provider: 'webhook',
    syncIntervalMs: 0, // push-based source
    ...(organizationName ? { organizationName } : {}),
    ...(defaultProjectName ? { defaultProjectName } : {}),
  };

  const credential = {
    kind: 'webhook_secret',
    webhookSecret,
  };

  return {
    channel: 'webhook',
    displayName,
    scope,
    credential,
    generatedSecret: webhookSecret,
  };
}

export function normalizeDingtalkRegistration(input = {}) {
  const displayName = cleanString(input?.displayName);
  if (!displayName || displayName.length > 120 || hasControlChars(displayName)) {
    throw new Error('invalid_dingtalk_name');
  }

  const auth = input?.credential && typeof input.credential === 'object' ? input.credential : input;
  const clientId = cleanString(auth?.clientId ?? auth?.appKey);
  const clientSecret = cleanString(auth?.clientSecret ?? auth?.appSecret);
  if (
    !clientId ||
    clientId.length > 128 ||
    hasControlChars(clientId) ||
    !clientSecret ||
    clientSecret.length > 256 ||
    hasControlChars(clientSecret)
  ) {
    throw new Error('invalid_dingtalk_credentials');
  }

  const robotCode = cleanString(auth?.robotCode ?? input?.robotCode);
  if (robotCode && (robotCode.length > 128 || hasControlChars(robotCode))) {
    throw new Error('invalid_dingtalk_credentials');
  }
  const corpId = cleanString(auth?.corpId ?? input?.corpId ?? input?.tenantKey);
  if (corpId && (corpId.length > 128 || /\s/.test(corpId) || hasControlChars(corpId))) {
    throw new Error('invalid_dingtalk_credentials');
  }
  const apiOrigin = normalizeHttpEndpoint(auth?.apiOrigin ?? auth?.baseUrl, {
    required: false,
    errorCode: 'invalid_dingtalk_api_origin',
  });

  const conversationIds = parseIdList(
    input?.conversationIds ?? input?.scope?.conversationIds,
    { max: 100, errorCode: 'invalid_dingtalk_conversations' },
  );
  const organizationName = cleanString(input?.organizationName ?? input?.scope?.organizationName);
  if (organizationName.length > 120 || hasControlChars(organizationName)) {
    throw new Error('invalid_organization_name');
  }
  const defaultProjectName = cleanString(input?.defaultProjectName ?? input?.scope?.defaultProjectName);
  if (defaultProjectName.length > 120 || hasControlChars(defaultProjectName)) {
    throw new Error('invalid_project_name');
  }
  const realtime =
    input?.realtime !== undefined
      ? Boolean(input.realtime)
      : input?.scope?.realtime !== undefined
        ? Boolean(input.scope.realtime)
        : true;
  const syncIntervalMs =
    input?.syncIntervalMs !== undefined
      ? normalizeSyncIntervalMs(input.syncIntervalMs, { allowNull: true })
      : null;

  const scope = {
    provider: 'dingtalk',
    realtime,
    ...(conversationIds.length ? { conversationIds } : {}),
    ...(organizationName ? { organizationName } : {}),
    ...(defaultProjectName ? { defaultProjectName } : {}),
    ...(corpId ? { corpId } : {}),
    ...(syncIntervalMs !== null ? { syncIntervalMs } : {}),
  };

  const credential = {
    kind: 'dingtalk_stream',
    clientId,
    clientSecret,
    ...(robotCode ? { robotCode } : {}),
    ...(corpId ? { corpId } : {}),
    ...(apiOrigin ? { apiOrigin } : {}),
  };

  return {
    channel: 'dingtalk',
    tenantKey: corpId,
    displayName,
    scope,
    credential,
  };
}
