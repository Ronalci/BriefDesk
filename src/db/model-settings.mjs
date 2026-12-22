import {
  buildCredentialAad,
  decryptCredential,
  DEFAULT_KEY_VERSION,
  encryptCredential,
} from './credentials.mjs';
import { prepareCached, withImmediateTransaction } from './schema.mjs';
import { ensureAppSettingsTable } from './sync-settings.mjs';
import { createFailoverProvider } from '../model/failover.mjs';
import { createProvider } from '../model/provider.mjs';

const MODEL_SETTINGS_KEY = 'model_settings';
const ALLOWED_PROVIDERS = new Set(['mock', 'openai', 'anthropic', 'ollama']);
const MAX_FAILOVER_PROVIDERS = 3;

export const MODEL_PRESETS = Object.freeze([
  {
    id: 'deepseek',
    label: 'DeepSeek',
    provider: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    requiresApiKey: true,
    hint: '填入 DeepSeek API Key 即可使用。',
  },
  {
    id: 'aliyun',
    label: '通义千问（阿里云）',
    provider: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    requiresApiKey: true,
    hint: '推荐 qwen-plus 主用，qwen-turbo 辅助提取。',
  },
  {
    id: 'volcengine',
    label: '豆包（火山引擎）',
    provider: 'openai',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-1-5-pro-32k-250115',
    requiresApiKey: true,
    hint: '填入火山方舟 API Key 与模型或接入点 ID。',
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    provider: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-plus',
    requiresApiKey: true,
    hint: '填入智谱 API Key 即可使用。',
  },
  {
    id: 'moonshot',
    label: 'Kimi（Moonshot）',
    provider: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-8k',
    requiresApiKey: true,
    hint: '填入 Moonshot API Key 即可使用。',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    requiresApiKey: true,
    hint: '填入 OpenAI API Key，或改成企业代理地址。',
  },
  {
    id: 'anthropic',
    label: 'Claude（Anthropic）',
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-5',
    requiresApiKey: true,
    hint: '支持 Claude 与 DeepSeek Anthropic 接口。',
  },
  {
    id: 'ollama',
    label: 'Ollama 本地模型（免 Key）',
    provider: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    defaultModel: 'qwen3:14b',
    requiresApiKey: false,
    hint: '全本地运行，免 Key；需先启动 ollama serve。',
  },
  {
    id: 'custom_openai',
    label: '自定义接口（OpenAI 兼容）',
    provider: 'openai',
    baseUrl: '',
    defaultModel: '',
    requiresApiKey: true,
    hint: '适用于 vLLM、OneAPI、SiliconFlow 等兼容服务。',
  },
  {
    id: 'mock',
    label: '离线模拟（仅演示）',
    provider: 'mock',
    baseUrl: '',
    defaultModel: 'mock-deterministic-v1',
    requiresApiKey: false,
    hint: '仅离线模拟，不发请求。',
  },
]);

function makeError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function maskApiKeyHint(rawKey) {
  const key = String(rawKey || '').trim();
  if (!key) return null;
  if (key.length <= 8) return `${key.slice(0, 2)}••••`;
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

export function normalizeModelBaseUrl(rawUrl, provider) {
  const value = String(rawUrl || '').trim();
  if (provider === 'mock') return '';
  if (!value) {
    if (provider === 'ollama') return 'http://127.0.0.1:11434';
    if (provider === 'anthropic') return 'https://api.anthropic.com';
    return 'https://api.deepseek.com/v1';
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw makeError('invalid_model_base_url', '接口地址格式无效，请以 http:// 或 https:// 开头。');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw makeError('invalid_model_base_url', '接口地址仅支持 http:// 或 https://。');
  }
  if (parsed.username || parsed.password) {
    throw makeError('invalid_model_base_url', '接口地址不能包含用户名或密码。');
  }
  return value.replace(/\/+$/, '');
}

function normalizeProviderType(raw) {
  const val = String(raw || 'mock').trim().toLowerCase();
  if (!ALLOWED_PROVIDERS.has(val)) {
    throw makeError('invalid_model_provider', `不支持的模型协议类型: ${raw}`);
  }
  return val;
}

function normalizeModelName(raw, provider) {
  const val = String(raw || '').trim();
  if (provider === 'mock') return val || 'mock-deterministic-v1';
  if (!val) {
    if (provider === 'ollama') return 'qwen3:14b';
    if (provider === 'anthropic') return 'claude-sonnet-4-5';
    return 'deepseek-chat';
  }
  if (val.length > 160) {
    throw makeError('invalid_model_name', '模型名称过长（最多 160 字符）。');
  }
  return val;
}

function normalizePresetId(rawPreset, provider, baseUrl) {
  const explicit = String(rawPreset || '').trim();
  if (MODEL_PRESETS.some((p) => p.id === explicit)) return explicit;
  if (provider === 'mock') return 'mock';
  if (provider === 'ollama') return 'ollama';
  if (provider === 'anthropic') return 'anthropic';
  if (/api\.deepseek\.com/i.test(baseUrl)) return 'deepseek';
  if (/dashscope\.aliyuncs\.com/i.test(baseUrl)) return 'aliyun';
  if (/ark\.cn-beijing\.volces\.com/i.test(baseUrl)) return 'volcengine';
  if (/open\.bigmodel\.cn/i.test(baseUrl)) return 'zhipu';
  if (/api\.moonshot\.cn/i.test(baseUrl)) return 'moonshot';
  if (/api\.openai\.com/i.test(baseUrl)) return 'openai';
  return 'custom_openai';
}

function encryptApiKeyBlob(apiKey, masterKey, role, keyVersion = DEFAULT_KEY_VERSION) {
  const trimmed = String(apiKey || '').trim();
  if (!trimmed) return null;
  const aad = buildCredentialAad({ connectionId: 'app_settings:model_settings', kind: role, keyVersion });
  const enc = encryptCredential({ apiKey: trimmed }, masterKey, { keyVersion, aad });
  return {
    ciphertextB64: enc.ciphertextB64,
    ivB64: enc.ivB64,
    tagB64: enc.tagB64,
    keyVersion: enc.keyVersion,
    hint: maskApiKeyHint(trimmed),
  };
}

function decryptApiKeyBlob(blob, masterKey, role) {
  if (!blob || !blob.ciphertextB64 || !blob.ivB64 || !blob.tagB64) return '';
  try {
    const aad = buildCredentialAad({
      connectionId: 'app_settings:model_settings',
      kind: role,
      keyVersion: blob.keyVersion || DEFAULT_KEY_VERSION,
    });
    const parsed = decryptCredential(blob, masterKey, { aad });
    return typeof parsed?.apiKey === 'string' ? parsed.apiKey : '';
  } catch {
    return '';
  }
}

function inferEnvRoleConfig(role = 'primary', fallbackProvider = null) {
  const isReview = role === 'review';
  const providerType = String(
    (isReview
      ? process.env.BRIEFDESK_REVIEW_PROVIDER || process.env.BRIEFDESK_PROVIDER
      : process.env.BRIEFDESK_PROVIDER) ||
      fallbackProvider?.name ||
      'mock',
  )
    .trim()
    .toLowerCase();
  const safeProvider = ALLOWED_PROVIDERS.has(providerType) ? providerType : 'mock';
  const rawBaseUrl = isReview
    ? process.env.BRIEFDESK_REVIEW_BASE_URL || process.env.BRIEFDESK_BASE_URL || ''
    : process.env.BRIEFDESK_BASE_URL ||
      (safeProvider === 'ollama'
        ? process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434'
        : safeProvider === 'anthropic'
          ? process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'
          : safeProvider === 'openai'
            ? process.env.OPENAI_BASE_URL || 'https://api.deepseek.com/v1'
            : '');
  let baseUrl = '';
  try {
    baseUrl = normalizeModelBaseUrl(rawBaseUrl, safeProvider);
  } catch {
    baseUrl = '';
  }
  const model =
    (isReview ? process.env.BRIEFDESK_REVIEW_MODEL : process.env.BRIEFDESK_MODEL) ||
    fallbackProvider?.model ||
    normalizeModelName('', safeProvider);
  const envKey =
    safeProvider === 'anthropic'
      ? process.env.ANTHROPIC_API_KEY || process.env.DEEPSEEK_API_KEY || ''
      : safeProvider === 'openai'
        ? process.env.OPENAI_API_KEY || process.env.DEEPSEEK_API_KEY || ''
        : '';
  return {
    preset: normalizePresetId('', safeProvider, baseUrl),
    provider: safeProvider,
    baseUrl,
    model,
    hasApiKey: Boolean(envKey),
    apiKeyHint: maskApiKeyHint(envKey),
  };
}

function readRawModelRow(db) {
  try {
    ensureAppSettingsTable(db);
    return prepareCached(
      db,
      `SELECT value_json, updated_at FROM app_settings WHERE key = ?`,
    ).get(MODEL_SETTINGS_KEY);
  } catch {
    return null;
  }
}

export function getModelSettings(db, { fallbackProvider = null, fallbackReviewProvider = null } = {}) {
  const row = readRawModelRow(db);
  let parsed = null;
  if (row?.value_json) {
    try {
      parsed = JSON.parse(row.value_json);
    } catch {
      parsed = null;
    }
  }

  if (!parsed || !parsed.primary) {
    const primary = inferEnvRoleConfig('primary', fallbackProvider);
    const hasDistinctReviewEnv = Boolean(
      process.env.BRIEFDESK_REVIEW_PROVIDER ||
        process.env.BRIEFDESK_REVIEW_MODEL ||
        (fallbackReviewProvider && fallbackReviewProvider !== fallbackProvider),
    );
    const review = hasDistinctReviewEnv
      ? { enabled: true, ...inferEnvRoleConfig('review', fallbackReviewProvider) }
      : { enabled: false, ...primary };
    const hasUtilityEnv = Boolean(process.env.BRIEFDESK_UTILITY_PROVIDER || process.env.BRIEFDESK_UTILITY_MODEL);
    const utility = hasUtilityEnv
      ? {
          enabled: true,
          preset: normalizePresetId(
            '',
            process.env.BRIEFDESK_UTILITY_PROVIDER || primary.provider,
            process.env.BRIEFDESK_UTILITY_BASE_URL || primary.baseUrl,
          ),
          provider: process.env.BRIEFDESK_UTILITY_PROVIDER || primary.provider,
          baseUrl: process.env.BRIEFDESK_UTILITY_BASE_URL || primary.baseUrl,
          model: process.env.BRIEFDESK_UTILITY_MODEL || primary.model,
          hasApiKey: Boolean(process.env.BRIEFDESK_UTILITY_API_KEY || primary.hasApiKey),
          apiKeyHint: maskApiKeyHint(process.env.BRIEFDESK_UTILITY_API_KEY || '') || primary.apiKeyHint,
        }
      : { enabled: false, ...primary };
    return {
      source: 'env',
      updatedAt: null,
      primary,
      review,
      utility,
      failover: { enabled: false, providers: [] },
      presets: MODEL_PRESETS,
    };
  }

  const primary = {
    preset: parsed.primary.preset || normalizePresetId('', parsed.primary.provider, parsed.primary.baseUrl),
    provider: parsed.primary.provider || 'mock',
    baseUrl: parsed.primary.baseUrl || '',
    model: parsed.primary.model || '',
    hasApiKey: Boolean(parsed.primary.encryptedApiKey?.ciphertextB64),
    apiKeyHint: parsed.primary.encryptedApiKey?.hint || null,
  };

  const reviewRaw = parsed.review || {};
  const review = {
    enabled: Boolean(reviewRaw.enabled),
    preset: reviewRaw.preset || primary.preset,
    provider: reviewRaw.provider || primary.provider,
    baseUrl: reviewRaw.baseUrl ?? primary.baseUrl,
    model: reviewRaw.model || primary.model,
    hasApiKey: Boolean(reviewRaw.encryptedApiKey?.ciphertextB64),
    apiKeyHint: reviewRaw.encryptedApiKey?.hint || null,
  };

  const utilityRaw = parsed.utility || {};
  const utility = {
    enabled: Boolean(utilityRaw.enabled),
    preset: utilityRaw.preset || primary.preset,
    provider: utilityRaw.provider || primary.provider,
    baseUrl: utilityRaw.baseUrl ?? primary.baseUrl,
    model: utilityRaw.model || primary.model,
    hasApiKey: Boolean(utilityRaw.encryptedApiKey?.ciphertextB64),
    apiKeyHint: utilityRaw.encryptedApiKey?.hint || null,
  };

  const failoverRaw = parsed.failover || {};
  const failoverProviders = Array.isArray(failoverRaw.providers)
    ? failoverRaw.providers.slice(0, MAX_FAILOVER_PROVIDERS).map((item) => ({
        preset: item.preset || normalizePresetId('', item.provider, item.baseUrl),
        provider: item.provider || 'openai',
        baseUrl: item.baseUrl || '',
        model: item.model || '',
        hasApiKey: Boolean(item.encryptedApiKey?.ciphertextB64),
        apiKeyHint: item.encryptedApiKey?.hint || null,
      }))
    : [];

  return {
    source: 'saved',
    updatedAt: row?.updated_at || null,
    primary,
    review,
    utility,
    failover: {
      enabled: Boolean(failoverRaw.enabled) && failoverProviders.length > 0,
      providers: failoverProviders,
    },
    presets: MODEL_PRESETS,
  };
}

export function saveModelSettings(
  db,
  {
    primary: primaryInput = {},
    review: reviewInput = null,
    utility: utilityInput = null,
    failover: failoverInput = null,
    getMasterKey,
    keyVersion = DEFAULT_KEY_VERSION,
    nowMs = Date.now(),
  } = {},
) {
  ensureAppSettingsTable(db);
  const existingRow = readRawModelRow(db);
  let existing = null;
  if (existingRow?.value_json) {
    try {
      existing = JSON.parse(existingRow.value_json);
    } catch {
      existing = null;
    }
  }

  const primaryProvider = normalizeProviderType(primaryInput.provider ?? existing?.primary?.provider ?? 'mock');
  const primaryBaseUrl = normalizeModelBaseUrl(
    primaryInput.baseUrl ?? existing?.primary?.baseUrl ?? '',
    primaryProvider,
  );
  const primaryModel = normalizeModelName(primaryInput.model ?? existing?.primary?.model ?? '', primaryProvider);
  const primaryPreset = normalizePresetId(primaryInput.preset, primaryProvider, primaryBaseUrl);

  let primaryEncryptedKey = existing?.primary?.encryptedApiKey || null;
  if (primaryInput.clearApiKey === true || primaryProvider === 'mock' || primaryProvider === 'ollama') {
    primaryEncryptedKey = null;
  } else if (typeof primaryInput.apiKey === 'string' && primaryInput.apiKey.trim()) {
    primaryEncryptedKey = encryptApiKeyBlob(primaryInput.apiKey, getMasterKey(), 'primary', keyVersion);
  }

  const reviewEnabled = reviewInput !== null && reviewInput !== undefined
    ? Boolean(reviewInput.enabled)
    : Boolean(existing?.review?.enabled);

  let reviewStored = {
    enabled: false,
    preset: primaryPreset,
    provider: primaryProvider,
    baseUrl: primaryBaseUrl,
    model: primaryModel,
    encryptedApiKey: null,
  };

  if (reviewEnabled) {
    const revInput = reviewInput || {};
    const revProvider = normalizeProviderType(revInput.provider ?? existing?.review?.provider ?? primaryProvider);
    const revBaseUrl = normalizeModelBaseUrl(
      revInput.baseUrl ?? existing?.review?.baseUrl ?? primaryBaseUrl,
      revProvider,
    );
    const revModel = normalizeModelName(revInput.model ?? existing?.review?.model ?? primaryModel, revProvider);
    const revPreset = normalizePresetId(revInput.preset, revProvider, revBaseUrl);

    let revEncryptedKey = existing?.review?.encryptedApiKey || null;
    if (revInput.clearApiKey === true || revProvider === 'mock' || revProvider === 'ollama') {
      revEncryptedKey = null;
    } else if (typeof revInput.apiKey === 'string' && revInput.apiKey.trim()) {
      revEncryptedKey = encryptApiKeyBlob(revInput.apiKey, getMasterKey(), 'review', keyVersion);
    }

    reviewStored = {
      enabled: true,
      preset: revPreset,
      provider: revProvider,
      baseUrl: revBaseUrl,
      model: revModel,
      encryptedApiKey: revEncryptedKey,
    };
  }

  const utilityEnabled = utilityInput !== null && utilityInput !== undefined
    ? Boolean(utilityInput.enabled)
    : Boolean(existing?.utility?.enabled);

  let utilityStored = {
    enabled: false,
    preset: primaryPreset,
    provider: primaryProvider,
    baseUrl: primaryBaseUrl,
    model: primaryModel,
    encryptedApiKey: null,
  };

  if (utilityEnabled) {
    const utilInput = utilityInput || {};
    const utilProvider = normalizeProviderType(utilInput.provider ?? existing?.utility?.provider ?? primaryProvider);
    const utilBaseUrl = normalizeModelBaseUrl(
      utilInput.baseUrl ?? existing?.utility?.baseUrl ?? primaryBaseUrl,
      utilProvider,
    );
    const utilModel = normalizeModelName(utilInput.model ?? existing?.utility?.model ?? primaryModel, utilProvider);
    const utilPreset = normalizePresetId(utilInput.preset, utilProvider, utilBaseUrl);

    let utilEncryptedKey = existing?.utility?.encryptedApiKey || null;
    if (utilInput.clearApiKey === true || utilProvider === 'mock' || utilProvider === 'ollama') {
      utilEncryptedKey = null;
    } else if (typeof utilInput.apiKey === 'string' && utilInput.apiKey.trim()) {
      utilEncryptedKey = encryptApiKeyBlob(utilInput.apiKey, getMasterKey(), 'utility', keyVersion);
    }

    utilityStored = {
      enabled: true,
      preset: utilPreset,
      provider: utilProvider,
      baseUrl: utilBaseUrl,
      model: utilModel,
      encryptedApiKey: utilEncryptedKey,
    };
  }

  let failoverStored = existing?.failover && typeof existing.failover === 'object'
    ? existing.failover
    : { enabled: false, providers: [] };

  if (failoverInput !== null && failoverInput !== undefined) {
    const foEnabled = Boolean(failoverInput.enabled);
    const rawList = Array.isArray(failoverInput.providers) ? failoverInput.providers.slice(0, MAX_FAILOVER_PROVIDERS) : [];
    const existingList = Array.isArray(existing?.failover?.providers) ? existing.failover.providers : [];
    const normalizedList = [];
    for (let idx = 0; idx < rawList.length; idx += 1) {
      const item = rawList[idx];
      if (!item || typeof item !== 'object') continue;
      const foProvider = normalizeProviderType(item.provider || 'openai');
      const foBaseUrl = normalizeModelBaseUrl(item.baseUrl || '', foProvider);
      const foModel = normalizeModelName(item.model || '', foProvider);
      const foPreset = normalizePresetId(item.preset, foProvider, foBaseUrl);
      const prevItem = existingList[idx] || null;
      let foEncryptedKey = prevItem?.encryptedApiKey || null;
      if (item.clearApiKey === true || foProvider === 'mock' || foProvider === 'ollama') {
        foEncryptedKey = null;
      } else if (typeof item.apiKey === 'string' && item.apiKey.trim()) {
        foEncryptedKey = encryptApiKeyBlob(item.apiKey, getMasterKey(), `failover_${idx}`, keyVersion);
      }
      normalizedList.push({
        preset: foPreset,
        provider: foProvider,
        baseUrl: foBaseUrl,
        model: foModel,
        encryptedApiKey: foEncryptedKey,
      });
    }
    failoverStored = {
      enabled: foEnabled && normalizedList.length > 0,
      providers: normalizedList,
    };
  }

  const updatedAt = new Date(nowMs).toISOString();
  const payload = JSON.stringify({
    primary: {
      preset: primaryPreset,
      provider: primaryProvider,
      baseUrl: primaryBaseUrl,
      model: primaryModel,
      encryptedApiKey: primaryEncryptedKey,
    },
    review: reviewStored,
    utility: utilityStored,
    failover: failoverStored,
  });

  withImmediateTransaction(db, () => {
    prepareCached(
      db,
      `INSERT INTO app_settings (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
    ).run(MODEL_SETTINGS_KEY, payload, updatedAt);
  });

  return getModelSettings(db);
}

/**
 * Resolve runtime { provider, reviewProvider, updatedAt, source } from saved encrypted DB settings,
 * or return the fallback providers when no DB override is stored.
 */
export function resolveConfiguredProviders(
  db,
  {
    getMasterKey,
    fallbackProvider = createProvider('mock'),
    fallbackReviewProvider = fallbackProvider,
    fetchImpl = fetch,
  } = {},
) {
  const row = readRawModelRow(db);
  if (!row?.value_json) {
    return {
      source: 'env',
      updatedAt: null,
      provider: fallbackProvider,
      reviewProvider: fallbackReviewProvider || fallbackProvider,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(row.value_json);
  } catch {
    return {
      source: 'env',
      updatedAt: null,
      provider: fallbackProvider,
      reviewProvider: fallbackReviewProvider || fallbackProvider,
    };
  }

  if (!parsed?.primary?.provider) {
    return {
      source: 'env',
      updatedAt: null,
      provider: fallbackProvider,
      reviewProvider: fallbackReviewProvider || fallbackProvider,
    };
  }

  const masterKey = getMasterKey();
  const primaryApiKey = decryptApiKeyBlob(parsed.primary.encryptedApiKey, masterKey, 'primary');
  const rawPrimary = createProvider(parsed.primary.provider, {
    ...(parsed.primary.baseUrl ? { baseUrl: parsed.primary.baseUrl } : {}),
    ...(parsed.primary.model ? { model: parsed.primary.model } : {}),
    ...(primaryApiKey ? { apiKey: primaryApiKey } : {}),
    fetchImpl,
  });

  // Build ordered failover backup chain when enabled
  const failoverList = Array.isArray(parsed.failover?.providers) ? parsed.failover.providers : [];
  const backupProviders = [];
  if (parsed.failover?.enabled && failoverList.length > 0) {
    for (let idx = 0; idx < failoverList.length; idx += 1) {
      const item = failoverList[idx];
      if (!item?.provider) continue;
      const foKey =
        decryptApiKeyBlob(item.encryptedApiKey, masterKey, `failover_${idx}`) ||
        (item.provider === parsed.primary.provider && item.baseUrl === parsed.primary.baseUrl
          ? primaryApiKey
          : '');
      backupProviders.push(
        createProvider(item.provider, {
          ...(item.baseUrl ? { baseUrl: item.baseUrl } : {}),
          ...(item.model ? { model: item.model } : {}),
          ...(foKey ? { apiKey: foKey } : {}),
          fetchImpl,
        }),
      );
    }
  }

  const primary =
    backupProviders.length > 0
      ? createFailoverProvider({
          primary: rawPrimary,
          backups: backupProviders,
          enabled: true,
        })
      : rawPrimary;

  let review = primary;
  if (parsed.review?.enabled && parsed.review?.provider) {
    const revApiKey =
      decryptApiKeyBlob(parsed.review.encryptedApiKey, masterKey, 'review') ||
      (parsed.review.provider === parsed.primary.provider && parsed.review.baseUrl === parsed.primary.baseUrl
        ? primaryApiKey
        : '');
    review = createProvider(parsed.review.provider, {
      ...(parsed.review.baseUrl ? { baseUrl: parsed.review.baseUrl } : {}),
      ...(parsed.review.model ? { model: parsed.review.model } : {}),
      ...(revApiKey ? { apiKey: revApiKey } : {}),
      fetchImpl,
    });
  }

  let utility = primary;
  if (parsed.utility?.enabled && parsed.utility?.provider) {
    const utilApiKey =
      decryptApiKeyBlob(parsed.utility.encryptedApiKey, masterKey, 'utility') ||
      (parsed.utility.provider === parsed.primary.provider && parsed.utility.baseUrl === parsed.primary.baseUrl
        ? primaryApiKey
        : '');
    utility = createProvider(parsed.utility.provider, {
      ...(parsed.utility.baseUrl ? { baseUrl: parsed.utility.baseUrl } : {}),
      ...(parsed.utility.model ? { model: parsed.utility.model } : {}),
      ...(utilApiKey ? { apiKey: utilApiKey } : {}),
      fetchImpl,
    });
  }

  return {
    source: 'saved',
    updatedAt: row.updated_at || null,
    provider: primary,
    reviewProvider: review,
    utilityProvider: utility,
    failoverEnabled: backupProviders.length > 0 && rawPrimary.name !== 'ollama' && rawPrimary.name !== 'mock',
    failoverBackups: backupProviders.length,
  };
}

/**
 * Build a one-off provider instance to test unsaved form inputs (falling back to the saved encrypted
 * API key when the user didn't re-enter their key in the form).
 */
export function buildTestProvider(
  db,
  {
    role = 'primary',
    provider: rawProvider,
    baseUrl: rawBaseUrl,
    model: rawModel,
    apiKey: rawApiKey,
    getMasterKey,
    fetchImpl = fetch,
  } = {},
) {
  const providerType = normalizeProviderType(rawProvider || 'mock');
  const baseUrl = normalizeModelBaseUrl(rawBaseUrl || '', providerType);
  const model = normalizeModelName(rawModel || '', providerType);

  let apiKey = typeof rawApiKey === 'string' ? rawApiKey.trim() : '';
  if (!apiKey && providerType !== 'mock' && providerType !== 'ollama') {
    const row = readRawModelRow(db);
    if (row?.value_json) {
      try {
        const parsed = JSON.parse(row.value_json);
        const masterKey = getMasterKey();
        if (role === 'review') {
          apiKey =
            decryptApiKeyBlob(parsed?.review?.encryptedApiKey, masterKey, 'review') ||
            decryptApiKeyBlob(parsed?.primary?.encryptedApiKey, masterKey, 'primary');
        } else {
          apiKey = decryptApiKeyBlob(parsed?.primary?.encryptedApiKey, masterKey, 'primary');
        }
      } catch {
        apiKey = '';
      }
    }
  }

  return createProvider(providerType, {
    ...(baseUrl ? { baseUrl } : {}),
    ...(model ? { model } : {}),
    ...(apiKey ? { apiKey } : {}),
    fetchImpl,
  });
}
