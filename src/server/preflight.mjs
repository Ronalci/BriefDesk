import { AuthenticationFailure, ImapFlow } from 'imapflow';
import { redactSecrets } from '../db/credentials.mjs';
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

  if (channel === 'feishu') {
    const hasApp = Boolean(data.appId && data.appSecret);
    const hasToken = Boolean(data.accessToken || data.tenantAccessToken || data.token);
    if (!hasApp && !hasToken) {
      return {
        ok: false,
        error: 'credential_incomplete',
        message: '飞书连接缺少 appId/appSecret 或访问令牌。',
        credentialStatus: 'invalid',
      };
    }
  } else if (channel === 'gmail') {
    const oauth = data.oauth || data.gmail || data.auth || data;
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
  } else if (channel === 'email' || channel === 'msgraph') {
    const imapAuth = data.imap?.auth || data.auth || data;
    const hasUserPass = Boolean(imapAuth?.user && (imapAuth?.pass || imapAuth?.password));
    const hasToken = Boolean(data.accessToken || data.refreshToken || data.token);
    if (!hasUserPass && !hasToken) {
      return {
        ok: false,
        error: 'credential_incomplete',
        message: '邮箱连接缺少认证用户名/授权码或 OAuth 令牌。',
        credentialStatus: 'invalid',
      };
    }
  } else if (channel === 'wecom') {
    const hasCorp = Boolean(data.corpId && (data.corpSecret || data.archiveSecret || data.secret));
    const hasToken = Boolean(data.accessToken || data.token || data.sidecarToken);
    if (!hasCorp && !hasToken) {
      return {
        ok: false,
        error: 'credential_incomplete',
        message: '企业微信连接缺少 corpId/密钥或访问令牌。',
        credentialStatus: 'invalid',
      };
    }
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
    const token = await client.getTenantAccessToken({ forceRefresh: true });
    return {
      ok: Boolean(token),
      details: {
        mode: 'feishu_token_probe',
        tokenObtained: Boolean(token),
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
