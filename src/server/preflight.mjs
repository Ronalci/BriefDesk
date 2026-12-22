import { AuthenticationFailure, ImapFlow } from 'imapflow';
import '../collectors/builtin-channels.mjs';
import { defaultChannelRegistry } from '../collectors/channel-registry.mjs';
import { redactSecrets } from '../db/credentials.mjs';
import { dingtalkClient } from '../dingtalk.mjs';
import { feishuClient } from '../feishu.mjs';
import { estimateCostUsd, extractJsonText } from '../model/provider.mjs';
import { EXTRACT_SCHEMA, validateSchema } from '../pipeline/schemas.mjs';

function sanitizeEndpoint(endpoint) {
  const raw = String(endpoint || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
    }
    return parsed.toString();
  } catch {
    return raw;
  }
}

function classifyAuthFailure(errorOrResult) {
  if (!errorOrResult) return null;
  const explicit = errorOrResult.credentialStatus;
  if (explicit && ['revoked', 'expired', 'invalid'].includes(explicit)) {
    return explicit;
  }
  if (errorOrResult.revoked === true || errorOrResult.authenticationFailed === true) {
    return 'revoked';
  }
  if (errorOrResult instanceof AuthenticationFailure) {
    return 'revoked';
  }
  const status = Number(errorOrResult.status ?? errorOrResult.statusCode ?? 0);
  const code = String(errorOrResult.code || '');
  const msg = String(errorOrResult.message || errorOrResult.error || '').toLowerCase();

  if (
    status === 401 ||
    status === 403 ||
    code === '99991663' ||
    code === '99991672' ||
    code === '99991664' ||
    code === 'invalid_grant' ||
    code === 'invalid_client' ||
    code === 'unauthorized_client' ||
    code === 'access_denied' ||
    code === 'access_token_unavailable' ||
    msg.includes('authenticationfailed') ||
    msg.includes('invalid credentials') ||
    msg.includes('invalid_grant') ||
    msg.includes('revoked') ||
    msg.includes('unauthorized') ||
    msg.includes('token invalid') ||
    msg.includes('no permission')
  ) {
    return msg.includes('expired') ? 'expired' : 'revoked';
  }
  if (msg.includes('expired')) {
    return 'expired';
  }
  return null;
}

/**
 * Run one structured model preflight check reusing EXTRACT_SCHEMA + validateSchema,
 * persisting endpoint, model, token usage, latency, and estimated cost to model_preflight_log.
 * Never throws so model outages never crash the server or block ingest.
 */
export async function runModelPreflight({ store, provider, nowMs = Date.now() }) {
  const providerName = provider?.name || 'unknown';
  const configuredModel = provider?.model || 'unknown';
  const configuredEndpoint = sanitizeEndpoint(provider?.endpoint || '');
  const started = performance.now();

  if (!provider || typeof provider.generate !== 'function') {
    const error = 'model_provider_not_configured';
    const log = store.recordModelPreflight({
      provider: providerName,
      model: configuredModel,
      endpoint: configuredEndpoint,
      ok: false,
      latencyMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
      error,
      nowMs,
    });
    return { ok: false, schemaValid: false, schemaErrors: [error], error, log, output: null };
  }

  const probeSource = {
    id: 'preflight_probe_1',
    version: 1,
    channel: 'system',
    sender: 'BriefDesk Preflight',
    date: new Date(nowMs).toISOString().slice(0, 10),
    text: 'BriefDesk 模型预检探针：请输出严格符合 EXTRACT_SCHEMA 的结构化 JSON，用于验证模型端点连通性与 Schema 合规性。',
  };

  try {
    const response = await provider.generate({
      stage: 'extract',
      schema: EXTRACT_SCHEMA,
      evidence: [probeSource],
      context: {
        allowedSourceIds: [probeSource.id],
        preflight: true,
      },
    });

    const latencyMs =
      response?.latencyMs != null
        ? Math.max(0, Math.round(Number(response.latencyMs)))
        : Math.max(1, Math.round(performance.now() - started));
    const model = response?.model || configuredModel;
    const endpoint = sanitizeEndpoint(response?.endpoint || configuredEndpoint);
    const usage = {
      inputTokens: Number(response?.usage?.inputTokens) || 0,
      outputTokens: Number(response?.usage?.outputTokens) || 0,
    };
    const estimatedCostUsd = estimateCostUsd(model, usage);

    const jsonText = response?.jsonText || extractJsonText(response?.rawText || '');
    let parsed = null;
    let schemaErrors = [];
    try {
      parsed = JSON.parse(jsonText);
      schemaErrors = validateSchema(parsed, EXTRACT_SCHEMA);
    } catch (parseErr) {
      schemaErrors = [
        `JSON parse error: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
      ];
    }

    const schemaValid = schemaErrors.length === 0;
    const error = schemaValid ? null : `schema_validation_failed: ${schemaErrors.join('; ')}`;
    const log = store.recordModelPreflight({
      provider: providerName,
      model,
      endpoint,
      ok: schemaValid,
      latencyMs,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      estimatedCostUsd,
      error,
      nowMs,
    });

    return {
      ok: schemaValid,
      schemaValid,
      schemaErrors,
      error,
      log,
      output: schemaValid ? parsed : null,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    const error = err instanceof Error ? err.message : String(err);
    const log = store.recordModelPreflight({
      provider: providerName,
      model: configuredModel,
      endpoint: configuredEndpoint,
      ok: false,
      latencyMs,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
      error,
      nowMs,
    });

    return {
      ok: false,
      schemaValid: false,
      schemaErrors: [error],
      error,
      log,
      output: null,
    };
  }
}

export function validateCredentialShape(channel, data) {
  if (!data || typeof data !== 'object' || Object.keys(data).length === 0) {
    return {
      ok: false,
      error: 'credential_incomplete',
      message: '凭证内容为空，无法完成连接校验。',
      credentialStatus: 'invalid',
    };
  }

  const descriptor = defaultChannelRegistry.get(channel);
  if (descriptor && typeof descriptor.validateCredentialShape === 'function') {
    return descriptor.validateCredentialShape(data);
  }

  return {
    ok: true,
    details: { mode: 'credential_validation', channel },
  };
}

async function defaultChannelProbe({ connection, credential, request = null }) {
  const data = credential.data || {};
  const isGmail =
    connection.channel === 'gmail' ||
    String(connection.scope?.provider || '').toLowerCase() === 'gmail' ||
    String(credential.kind || '').toLowerCase() === 'gmail_oauth';

  if (isGmail) {
    return validateCredentialShape('gmail', data);
  }

  if (connection.channel === 'email') {
    const imapCfg = data.imap || (data.host ? data : null);
    if (imapCfg?.host) {
      const client = new ImapFlow({
        host: imapCfg.host,
        port: Number(imapCfg.port) || 993,
        secure: imapCfg.secure ?? Number(imapCfg.port || 993) === 993,
        doSTARTTLS: imapCfg.doSTARTTLS,
        logger: false,
        connectionTimeout: 10_000,
        greetingTimeout: 8_000,
        socketTimeout: 10_000,
        auth: imapCfg.auth || { user: imapCfg.user, pass: imapCfg.pass || imapCfg.password },
      });
      await client.connect();
      try {
        const folder = data.folder || connection.scope?.folders?.[0]?.path || connection.scope?.folders?.[0] || 'INBOX';
        const mailbox = await client.mailboxOpen(folder, { readOnly: true });
        return {
          ok: true,
          details: {
            mode: 'imap_examine',
            folder,
            readOnly: true,
            exists: mailbox.exists,
            uidValidity: mailbox.uidValidity != null ? String(mailbox.uidValidity) : null,
          },
        };
      } finally {
        await client.logout().catch(() => {});
      }
    }
  }

  const liveRequested = Boolean(request?.body?.live);
  if (connection.channel === 'feishu' && data.appId && data.appSecret && (data.baseUrl || liveRequested)) {
    const client = feishuClient({
      appId: data.appId,
      appSecret: data.appSecret,
      ...(data.baseUrl ? { baseUrl: data.baseUrl } : {}),
      requestTimeoutMs: 5_000,
      maxRetries: 0,
    });
    const token = await client.authorize(true);
    return {
      ok: Boolean(token),
      details: {
        mode: 'feishu_token_probe',
        tokenObtained: Boolean(token),
      },
    };
  }

  if (connection.channel === 'dingtalk' && (data.clientId || data.appKey) && (data.clientSecret || data.appSecret) && (data.apiOrigin || liveRequested)) {
    const client = dingtalkClient({
      clientId: data.clientId || data.appKey,
      clientSecret: data.clientSecret || data.appSecret,
      ...(data.apiOrigin ? { apiOrigin: data.apiOrigin } : {}),
      requestTimeoutMs: 5_000,
      maxRetries: 0,
    });
    const token = await client.authorize(true);
    const stream = await client.openStreamConnection();
    return {
      ok: Boolean(token && stream?.endpoint),
      details: {
        mode: 'dingtalk_stream_probe',
        tokenObtained: Boolean(token),
        streamReady: Boolean(stream?.endpoint),
      },
    };
  }

  if (connection.channel === 'wecom' && data.sidecarUrl && liveRequested) {
    const endpoint = `${String(data.sidecarUrl).replace(/\/+$/, '')}/health`;
    const headers = {};
    if (data.sidecarToken) headers.Authorization = `Bearer ${data.sidecarToken}`;
    const res = await fetch(endpoint, { headers, signal: AbortSignal.timeout(5_000) });
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        statusCode: res.status,
        error: 'sidecar_unauthorized',
        message: '企业微信 Sidecar 鉴权失败，请检查 Sidecar Token。',
        credentialStatus: 'revoked',
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        statusCode: res.status,
        error: 'sidecar_unhealthy',
        message: `企业微信 Sidecar 健康检查返回 HTTP ${res.status}。`,
      };
    }
    return {
      ok: true,
      details: {
        mode: 'wecom_sidecar_health',
        status: res.status,
      },
    };
  }

  return validateCredentialShape(connection.channel, data);
}

/**
 * Probe a connection using its encrypted credential and an optional injected probe callback.
 * Missing, tampered, expired, or revoked credentials update connection & credential statuses cleanly.
 */
export async function runConnectionProbe({
  store,
  connectionId,
  kind = null,
  probe = null,
  connectionProbers = null,
  nowMs = Date.now(),
  request = null,
}) {
  const existing = store.listConnectionMetadata({ connectionId, nowMs })[0];
  if (!existing) {
    return { found: false, ok: false, statusCode: 404, error: 'connection_not_found' };
  }

  const credMeta = store.getCredentialMetadata({ connectionId, kind, nowMs });
  if (!credMeta) {
    store.updateConnectionStatus({ connectionId, status: 'error', touchLastSyncedAt: false, nowMs });
    return {
      found: true,
      ok: false,
      statusCode: 400,
      error: 'credential_missing',
      message: '连接尚未配置凭证，无法执行探测。',
      connectionStatus: 'error',
      credentialStatus: null,
      connection: store.listConnectionMetadata({ connectionId, nowMs })[0],
    };
  }

  let credential;
  try {
    credential = store.loadConnectionCredential({ connectionId, kind: credMeta.kind, nowMs });
  } catch (err) {
    const code = err?.code || 'credential_error';
    if (code === 'credential_decryption_failed') {
      store.markCredentialStatus({
        connectionId,
        kind: credMeta.kind,
        status: 'invalid',
        connectionStatus: 'error',
        touchLastSyncedAt: false,
        nowMs,
      });
      return {
        found: true,
        ok: false,
        statusCode: 400,
        error: 'credential_decryption_failed',
        message: err.message,
        connectionStatus: 'error',
        credentialStatus: 'invalid',
        connection: store.listConnectionMetadata({ connectionId, nowMs })[0],
      };
    }

    const nextCredStatus =
      code === 'credential_revoked' ? 'revoked' : code === 'credential_expired' ? 'expired' : 'invalid';
    const nextConnStatus = nextCredStatus === 'revoked' ? 'revoked' : 'error';
    store.markCredentialStatus({
      connectionId,
      kind: credMeta.kind,
      status: nextCredStatus,
      connectionStatus: nextConnStatus,
      touchLastSyncedAt: false,
      nowMs,
    });
    return {
      found: true,
      ok: false,
      statusCode: 401,
      error: code,
      message: err.message,
      connectionStatus: nextConnStatus,
      credentialStatus: nextCredStatus,
      connection: store.listConnectionMetadata({ connectionId, nowMs })[0],
    };
  }

  const providerKey = String(existing.scope?.provider || '').trim().toLowerCase();
  const isGmailKind = String(credential.kind || '').trim().toLowerCase() === 'gmail_oauth';
  const probeFn =
    probe ||
    connectionProbers?.[existing.channel] ||
    (providerKey ? connectionProbers?.[providerKey] : null) ||
    (isGmailKind ? connectionProbers?.gmail : null) ||
    null;
  try {
    const probeRes = probeFn
      ? await probeFn({ connection: existing, credential, store, request })
      : await defaultChannelProbe({ connection: existing, credential, request });

    if (probeRes && probeRes.ok === false) {
      const authStatus = classifyAuthFailure(probeRes);
      const nextCredStatus = authStatus || credential.status;
      const nextConnStatus =
        probeRes.connectionStatus || (nextCredStatus === 'revoked' ? 'revoked' : 'error');

      if (authStatus) {
        store.markCredentialStatus({
          connectionId,
          kind: credential.kind,
          status: authStatus,
          connectionStatus: nextConnStatus,
          touchLastSyncedAt: false,
          nowMs,
        });
      } else {
        store.updateConnectionStatus({
          connectionId,
          status: nextConnStatus,
          touchLastSyncedAt: false,
          nowMs,
        });
      }

      return {
        found: true,
        ok: false,
        statusCode: probeRes.statusCode || (authStatus ? 401 : 502),
        error: probeRes.error || (authStatus ? `credential_${authStatus}` : 'probe_failed'),
        message: probeRes.message || probeRes.error || '连接探测失败',
        connectionStatus: nextConnStatus,
        credentialStatus: nextCredStatus,
        details: redactSecrets(probeRes.details ?? null),
        connection: store.listConnectionMetadata({ connectionId, nowMs })[0],
      };
    }

    store.markCredentialStatus({
      connectionId,
      kind: credential.kind,
      status: 'active',
      connectionStatus: 'active',
      touchLastSyncedAt: false,
      nowMs,
    });

    return {
      found: true,
      ok: true,
      statusCode: 200,
      connectionStatus: 'active',
      credentialStatus: 'active',
      details: redactSecrets(probeRes?.details ?? null),
      probedAt: new Date(nowMs).toISOString(),
      connection: store.listConnectionMetadata({ connectionId, nowMs })[0],
    };
  } catch (err) {
    const authStatus = classifyAuthFailure(err);
    const nextCredStatus = authStatus || credential.status;
    const nextConnStatus = nextCredStatus === 'revoked' ? 'revoked' : 'error';

    if (authStatus) {
      store.markCredentialStatus({
        connectionId,
        kind: credential.kind,
        status: authStatus,
        connectionStatus: nextConnStatus,
        touchLastSyncedAt: false,
        nowMs,
      });
    } else {
      store.updateConnectionStatus({
        connectionId,
        status: 'error',
        touchLastSyncedAt: false,
        nowMs,
      });
    }

    return {
      found: true,
      ok: false,
      statusCode: authStatus ? 401 : 502,
      error: authStatus ? `credential_${authStatus}` : 'probe_failed',
      message: err instanceof Error ? err.message : String(err),
      connectionStatus: nextConnStatus,
      credentialStatus: nextCredStatus,
      connection: store.listConnectionMetadata({ connectionId, nowMs })[0],
    };
  }
}

export function translateConnectionError(error) {
  const code = String(error?.code || '').trim();
  const raw = String(error?.message || error || '').trim();
  const lower = `${code} ${raw}`.toLowerCase();

  if (
    error instanceof AuthenticationFailure ||
    lower.includes('authenticationfailed') ||
    lower.includes('auth failed') ||
    lower.includes('login failed') ||
    lower.includes('invalid credentials') ||
    lower.includes('command failed') && lower.includes('login')
  ) {
    return '账号或授权码验证失败：请确认已在邮箱网页端开启 IMAP，并填入「客户端专用密码 / 授权码」（不是网页登录密码）。';
  }
  if (lower.includes('enotfound') || lower.includes('eai_again')) {
    return '找不到服务器地址：请检查服务器域名拼写是否正确，以及当前网络是否正常。';
  }
  if (lower.includes('econnrefused')) {
    return '无法连接到目标端口：请确认服务已启动且端口号正确（邮箱 IMAP TLS 通常为 993）。';
  }
  if (lower.includes('etimedout') || lower.includes('timeout') || lower.includes('aborterror')) {
    return '连接超时：请检查网络、代理或防火墙设置后重试。';
  }
  if (code === '99991663' || code === '99991664' || lower.includes('token invalid') || lower.includes('invalid app')) {
    return '飞书 App ID 或 App Secret 无效：请在飞书开放平台重新核对应用凭证。';
  }
  if (code === '99991672' || lower.includes('no permission') || lower.includes('permission')) {
    return '飞书应用缺少只读权限：请在飞书开放平台开通 im:chat:readonly 与 im:message.group_msg 并发布应用版本。';
  }
  if (lower.includes('invalidclient') || lower.includes('invalidapp') || lower.includes('invalid_client')) {
    return '钉钉 Client ID (AppKey) 或 Client Secret 无效：请在钉钉开放平台「应用凭证」页面重新核对。';
  }
  if (lower.includes('certificate') || lower.includes('self signed') || lower.includes('tls')) {
    return 'TLS 证书校验失败：请检查服务器域名与 TLS 端口（通常为 993）是否匹配。';
  }
  return raw || '连接测试失败，请核对填写的配置与网络环境。';
}

export async function testDraftConnection({
  kind,
  body = {},
  fetchImpl = fetch,
  imapClientFactory = null,
} = {}) {
  const normalizedKind = String(kind || body.kind || '').trim().toLowerCase();

  if (normalizedKind === 'mail' || normalizedKind === 'email') {
    const driver = String(body.driver || '').trim().toLowerCase();
    const isImap = ['imap', 'exmail', 'qqmail', 'aliyun', 'netease'].includes(driver);
    if (isImap) {
      const host = String(body.host || '').trim();
      const port = Number(body.port || 993);
      const user = String(body.user || '').trim();
      const pass = String(body.pass || body.password || '').trim();
      if (!host || !Number.isFinite(port) || port < 1 || port > 65535 || !user || !pass) {
        return {
          ok: false,
          statusCode: 400,
          error: 'invalid_imap_credentials',
          message: '请先完整填写 IMAP 服务器、端口、邮箱账号和客户端授权码。',
        };
      }
      const createClient =
        imapClientFactory ||
        ((cfg) => new ImapFlow({
          host: cfg.host,
          port: cfg.port,
          secure: cfg.port === 993,
          logger: false,
          connectionTimeout: 8_000,
          greetingTimeout: 6_000,
          socketTimeout: 8_000,
          auth: { user: cfg.user, pass: cfg.pass },
        }));
      const client = createClient({ host, port, user, pass });
      try {
        await client.connect();
        const mailbox = await client.mailboxOpen('INBOX', { readOnly: true });
        return {
          ok: true,
          statusCode: 200,
          message: `邮箱连接成功（只读模式已验证，收件箱共 ${mailbox?.exists ?? 0} 封邮件，不会改动未读状态）`,
          details: { mode: 'imap_examine', folder: 'INBOX', exists: mailbox?.exists ?? 0 },
        };
      } catch (err) {
        return {
          ok: false,
          statusCode: 400,
          error: 'imap_connection_failed',
          message: translateConnectionError(err),
        };
      } finally {
        await client.logout?.().catch(() => {});
      }
    }

    const shape = validateCredentialShape(driver === 'gmail' ? 'gmail' : 'msgraph', body);
    if (!shape.ok) {
      return { ok: false, statusCode: 400, error: shape.error, message: shape.message };
    }
    return {
      ok: true,
      statusCode: 200,
      message: 'OAuth 凭证格式校验通过，保存后首次同步将验证租户权限。',
      details: shape.details,
    };
  }

  if (normalizedKind === 'feishu') {
    const appId = String(body.appId || '').trim();
    const appSecret = String(body.appSecret || '').trim();
    const baseUrl = String(body.baseUrl || '').trim();
    if (!appId || !appSecret) {
      return {
        ok: false,
        statusCode: 400,
        error: 'invalid_feishu_credentials',
        message: '请先填写飞书 App ID 和 App Secret。',
      };
    }
    if (baseUrl) {
      try {
        const parsed = new URL(baseUrl);
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('invalid_url');
      } catch {
        return { ok: false, statusCode: 400, error: 'invalid_feishu_base_url', message: '飞书 API 地址格式无效。' };
      }
    }
    try {
      const client = feishuClient({
        appId,
        appSecret,
        ...(baseUrl ? { baseUrl } : {}),
        fetchRequest: fetchImpl,
        requestTimeoutMs: 6_000,
        maxRetries: 0,
      });
      const token = await client.authorize(true);
      if (!token) {
        return { ok: false, statusCode: 400, error: 'feishu_auth_failed', message: '未能换取飞书访问令牌，请核对 App ID 与 App Secret。' };
      }
      return {
        ok: true,
        statusCode: 200,
        message: '飞书应用凭证校验通过，可以正常拉取群列表与消息。',
        details: { mode: 'feishu_token_probe', tokenObtained: true },
      };
    } catch (err) {
      return {
        ok: false,
        statusCode: 400,
        error: 'feishu_test_failed',
        message: translateConnectionError(err),
      };
    }
  }

  if (normalizedKind === 'dingtalk') {
    const clientId = String(body.clientId || body.appKey || '').trim();
    const clientSecret = String(body.clientSecret || body.appSecret || '').trim();
    const apiOrigin = String(body.apiOrigin || body.baseUrl || '').trim();
    if (!clientId || !clientSecret) {
      return {
        ok: false,
        statusCode: 400,
        error: 'invalid_dingtalk_credentials',
        message: '请先填写钉钉 Client ID (AppKey) 和 Client Secret (AppSecret)。',
      };
    }
    if (apiOrigin) {
      try {
        const parsed = new URL(apiOrigin);
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('invalid_url');
      } catch {
        return { ok: false, statusCode: 400, error: 'invalid_dingtalk_api_origin', message: '钉钉 API 地址格式无效。' };
      }
    }
    try {
      const client = dingtalkClient({
        clientId,
        clientSecret,
        ...(apiOrigin ? { apiOrigin } : {}),
        fetchRequest: fetchImpl,
        requestTimeoutMs: 6_000,
        maxRetries: 0,
      });
      const token = await client.authorize(true);
      const stream = await client.openStreamConnection();
      if (!token || !stream?.endpoint) {
        return { ok: false, statusCode: 400, error: 'dingtalk_auth_failed', message: '未能换取钉钉令牌或 Stream 网关连接票据，请核对应用凭证并确认已开启 Stream 模式。' };
      }
      return {
        ok: true,
        statusCode: 200,
        message: '钉钉应用凭证与 Stream 长连接网关校验通过（无需公网回调域名）。',
        details: { mode: 'dingtalk_stream_probe', tokenObtained: true, streamReady: true },
      };
    } catch (err) {
      return {
        ok: false,
        statusCode: 400,
        error: 'dingtalk_test_failed',
        message: translateConnectionError(err),
      };
    }
  }

  if (normalizedKind === 'wecom') {
    const sidecarUrl = String(body.sidecarUrl || '').trim();
    const sidecarToken = String(body.sidecarToken || '').trim();
    if (!sidecarUrl || !sidecarToken) {
      return {
        ok: false,
        statusCode: 400,
        error: 'invalid_wecom_credentials',
        message: '请先填写企业微信存档服务地址与访问令牌。',
      };
    }
    let endpoint;
    try {
      const parsed = new URL(sidecarUrl);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('invalid_url');
      endpoint = `${sidecarUrl.replace(/\/+$/, '')}/health`;
    } catch {
      return { ok: false, statusCode: 400, error: 'invalid_wecom_sidecar_url', message: '存档服务地址必须是合法的 http(s) 地址。' };
    }
    try {
      const res = await fetchImpl(endpoint, {
        headers: { Authorization: `Bearer ${sidecarToken}` },
        signal: AbortSignal.timeout(5_000),
      });
      if (res.status === 401 || res.status === 403) {
        return { ok: false, statusCode: 400, error: 'sidecar_unauthorized', message: '存档服务令牌验证失败，请核对访问令牌。' };
      }
      if (!res.ok) {
        return { ok: false, statusCode: 400, error: 'sidecar_unhealthy', message: `存档服务返回异常状态（HTTP ${res.status}），请检查服务运行状态。` };
      }
      return {
        ok: true,
        statusCode: 200,
        message: '企业微信会话存档服务连接正常。',
        details: { mode: 'wecom_sidecar_health', status: res.status },
      };
    } catch (err) {
      return {
        ok: false,
        statusCode: 400,
        error: 'wecom_test_failed',
        message: translateConnectionError(err),
      };
    }
  }

  return {
    ok: false,
    statusCode: 400,
    error: 'unsupported_connection_kind',
    message: '暂不支持该来源类型的连通性测试。',
  };
}
