/**
 * Lightweight, zero-dependency DingTalk Open Platform client + Stream WebSocket client.
 *
 * Uses Node.js 22+ built-in `fetch` and `WebSocket` so macOS / Linux / Docker private
 * deployments can connect to DingTalk Stream mode without public webhook URLs or extra deps.
 *
 * Protocol reference (DingTalk Open Platform Stream v1.0):
 *  1. POST /v1.0/gateway/connections/open { clientId, clientSecret, subscriptions, ua, localIp }
 *     -> { endpoint: "wss://...", ticket: "..." }
 *  2. Connect WebSocket to `${endpoint}?ticket=${encodeURIComponent(ticket)}`
 *  3. Respond to SYSTEM/ping frames with { code: 200, headers: frame.headers, message: "OK", data: frame.data }
 *  4. Reconnect with exponential backoff on SYSTEM/disconnect or socket close
 *  5. ACK CALLBACK/EVENT frames with { code: 200, headers: { contentType, messageId }, message: "OK", data: ... }
 */

const DEFAULT_API_ORIGIN = 'https://api.dingtalk.com';
const DEFAULT_UA = 'briefdesk-dingtalk-stream/1.0';
const DEFAULT_SUBSCRIPTIONS = Object.freeze([
  { type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' },
]);

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const AUTH_ERROR_CODES = new Set([
  'InvalidAuthentication',
  'InvalidAccessToken',
  'Forbidden.AccessDenied.AccessTokenInvalid',
  'invalidClientId',
  'invalidClientSecret',
  'invalidAppKey',
  'invalidAppSecret',
  '40001',
  '40014',
  '42001',
]);

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerValue) {
  if (!headerValue) return null;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

export class DingTalkApiError extends Error {
  constructor(
    message,
    {
      status = null,
      code = null,
      retryable = false,
      rateLimited = false,
      tokenInvalid = false,
      revoked = false,
    } = {},
  ) {
    super(message);
    this.name = 'DingTalkApiError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.rateLimited = rateLimited;
    this.tokenInvalid = tokenInvalid;
    this.revoked = revoked;
  }
}

function normalizeWsUrl(endpoint, ticket) {
  const raw = String(endpoint || '').trim();
  if (!raw) throw new Error('钉钉 Stream 网关未返回 endpoint');
  const parsed = new URL(raw);
  if (!['ws:', 'wss:'].includes(parsed.protocol)) {
    throw new Error(`钉钉 Stream 网关返回了不支持的协议: ${parsed.protocol}`);
  }
  if (ticket) {
    parsed.searchParams.set('ticket', String(ticket));
  }
  return parsed.toString();
}

export function dingtalkClient({
  clientId,
  clientSecret,
  apiOrigin = DEFAULT_API_ORIGIN,
  fetchRequest = fetch,
  maxRetries = 3,
  baseRetryMs = 250,
  maxRetryMs = 10_000,
  requestTimeoutMs = 8_000,
  sleep = defaultSleep,
  now = () => Date.now(),
} = {}) {
  const resolvedOrigin = String(apiOrigin || DEFAULT_API_ORIGIN).trim().replace(/\/+$/, '') || DEFAULT_API_ORIGIN;
  let token = null;
  let pendingToken = null;

  async function rawFetch(path, { method = 'POST', body = null, query = null, accessToken = null } = {}) {
    const url = new URL(path, resolvedOrigin);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value != null) url.searchParams.set(key, String(value));
    }

    const response = await fetchRequest(url, {
      method,
      headers: {
        ...(body !== null ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
        ...(accessToken ? { 'x-acs-dingtalk-access-token': accessToken } : {}),
      },
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(requestTimeoutMs),
    });

    let result = null;
    try {
      result = await response.json();
    } catch {
      result = null;
    }

    const apiCode = result?.code ?? result?.errcode ?? null;
    const apiMessage = result?.message || result?.errmsg || null;
    const strCode = apiCode !== null && apiCode !== undefined ? String(apiCode) : null;

    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'));
      const is429 = response.status === 429;
      const is5xx = response.status >= 500;
      const is401 = response.status === 401 || (strCode !== null && AUTH_ERROR_CODES.has(strCode));
      const isRevoked =
        response.status === 403 ||
        (response.status === 400 && /invalidclient|invalidapp|secret|auth/i.test(`${strCode || ''} ${apiMessage || ''}`)) ||
        (strCode !== null && /invalidClient|invalidApp|Forbidden|AccessDenied/i.test(strCode));
      const err = new DingTalkApiError(
        `钉钉接口 HTTP ${response.status}${strCode ? ` (${strCode})` : ''}${apiMessage ? `: ${apiMessage}` : ''}`,
        {
          status: response.status,
          code: strCode,
          retryable: RETRYABLE_HTTP_STATUSES.has(response.status),
          rateLimited: is429,
          tokenInvalid: is401,
          revoked: isRevoked,
        },
      );
      err.retryAfterMs = retryAfterMs;
      throw err;
    }

    if (result && result.errcode !== undefined && Number(result.errcode) !== 0) {
      const isAuth = AUTH_ERROR_CODES.has(strCode);
      throw new DingTalkApiError(`钉钉接口错误 ${strCode}${apiMessage ? `: ${apiMessage}` : ''}`, {
        status: response.status,
        code: strCode,
        retryable: strCode === '-1' || strCode === '88',
        rateLimited: strCode === '88',
        tokenInvalid: isAuth,
        revoked: isAuth && strCode !== '42001',
      });
    }

    return result;
  }

  async function requestWithRetry(path, optionsFactory) {
    let attempt = 0;
    while (true) {
      try {
        const opts = typeof optionsFactory === 'function' ? optionsFactory() : optionsFactory;
        return await rawFetch(path, opts);
      } catch (error) {
        const isTransientNetwork = !(error instanceof DingTalkApiError);
        const retryable = error instanceof DingTalkApiError ? error.retryable : isTransientNetwork;
        if (!retryable || attempt >= maxRetries) {
          throw error;
        }
        const backoff = Math.min(maxRetryMs, baseRetryMs * (2 ** attempt));
        const waitMs = error?.retryAfterMs != null ? Math.min(maxRetryMs, error.retryAfterMs) : backoff;
        attempt += 1;
        await sleep(waitMs);
      }
    }
  }

  async function authorize(forceRefresh = false) {
    if (!clientId || !clientSecret) {
      throw new DingTalkApiError('钉钉连接缺少 clientId 或 clientSecret', {
        status: 400,
        code: 'credential_incomplete',
        revoked: false,
      });
    }
    if (forceRefresh) {
      token = null;
    }
    if (!pendingToken) {
      pendingToken = requestWithRetry('/v1.0/oauth2/accessToken', () => ({
        method: 'POST',
        body: { appKey: clientId, appSecret: clientSecret },
      }))
        .then((result) => {
          const value = result?.accessToken;
          const validFor = Number(result?.expireIn);
          if (!value || !Number.isFinite(validFor) || validFor <= 0) {
            throw new DingTalkApiError('钉钉未返回有效的 accessToken', {
              status: 502,
              code: 'invalid_access_token_response',
            });
          }
          token = { value, expiresAt: now() + validFor * 1_000 };
          return value;
        })
        .finally(() => {
          pendingToken = null;
        });
    }
    return pendingToken;
  }

  async function getAccessToken(forceRefresh = false) {
    if (!forceRefresh && token && token.expiresAt - now() >= 60_000) {
      return token.value;
    }
    return authorize(forceRefresh);
  }

  async function withAccessToken(path, options) {
    for (let authAttempt = 0; authAttempt < 2; authAttempt += 1) {
      const accessToken = await getAccessToken(authAttempt > 0);
      try {
        return await requestWithRetry(path, () => ({ ...options, accessToken }));
      } catch (error) {
        if (error instanceof DingTalkApiError && error.tokenInvalid && authAttempt === 0) {
          token = null;
          continue;
        }
        throw error;
      }
    }
  }

  async function openStreamConnection({
    subscriptions = DEFAULT_SUBSCRIPTIONS,
    ua = DEFAULT_UA,
    localIp = '127.0.0.1',
  } = {}) {
    if (!clientId || !clientSecret) {
      throw new DingTalkApiError('启动钉钉 Stream 长连接需要 clientId 和 clientSecret', {
        status: 400,
        code: 'credential_incomplete',
      });
    }
    const result = await requestWithRetry('/v1.0/gateway/connections/open', () => ({
      method: 'POST',
      body: {
        clientId,
        clientSecret,
        subscriptions,
        ua,
        localIp,
      },
    }));
    const endpoint = String(result?.endpoint || '').trim();
    const ticket = String(result?.ticket || '').trim();
    if (!endpoint || !ticket) {
      throw new DingTalkApiError('钉钉 Stream 网关未返回有效的 endpoint/ticket', {
        status: 502,
        code: 'invalid_stream_ticket',
      });
    }
    return {
      endpoint,
      ticket,
      wsUrl: normalizeWsUrl(endpoint, ticket),
    };
  }

  async function sendOtoMessage({ robotCode = clientId, userIds = [], msgKey = 'sampleMarkdown', msgParam } = {}) {
    const cleanIds = (Array.isArray(userIds) ? userIds : [userIds])
      .map((id) => String(id || '').trim())
      .filter(Boolean);
    if (!cleanIds.length) {
      throw new DingTalkApiError('发送钉钉单聊通知需要至少一个 userId', {
        status: 400,
        code: 'recipient_required',
      });
    }
    return withAccessToken('/v1.0/robot/oToMessages/batchSend', {
      method: 'POST',
      body: {
        robotCode: String(robotCode || clientId || '').trim(),
        userIds: cleanIds,
        msgKey,
        msgParam: typeof msgParam === 'string' ? msgParam : JSON.stringify(msgParam ?? {}),
      },
    });
  }

  return {
    authorize,
    getAccessToken,
    openStreamConnection,
    sendOtoMessage,
  };
}

/**
 * Create a resilient DingTalk Stream WebSocket client using Node 22+ native WebSocket.
 */
export function createDingTalkStreamConnection({
  client,
  subscriptions = DEFAULT_SUBSCRIPTIONS,
  onCallback = null,
  onEvent = null,
  onStatusChange = null,
  WebSocketImpl = globalThis.WebSocket,
  reconnectBaseMs = 1_500,
  reconnectMaxMs = 30_000,
  sleep = defaultSleep,
  now = () => Date.now(),
} = {}) {
  if (!client || typeof client.openStreamConnection !== 'function') {
    throw new Error('dingtalk client with openStreamConnection() is required');
  }

  let ws = null;
  let stopped = false;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let state = 'idle'; // idle | connecting | connected | reconnecting | stopped | error
  let startedAt = null;
  let lastEventAt = null;
  let lastPingAt = null;
  let lastError = null;
  let pendingStart = null;

  function setStatus(nextState, err = null) {
    state = nextState;
    if (err !== undefined) {
      lastError = err ? (err instanceof Error ? err.message : String(err)) : null;
    }
    try {
      onStatusChange?.(getStatus());
    } catch {
      // status callbacks must not break stream lifecycle
    }
  }

  function getStatus() {
    return {
      active: state === 'connected' || state === 'connecting' || state === 'reconnecting',
      state,
      startedAt,
      lastEventAt,
      lastPingAt,
      lastError,
      reconnectAttempt,
    };
  }

  function safeSend(socket, payload) {
    if (!socket || socket.readyState !== 1) return false;
    try {
      socket.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect(reason) {
    if (stopped) return;
    clearReconnectTimer();
    const delay = Math.min(reconnectMaxMs, reconnectBaseMs * (2 ** Math.min(reconnectAttempt, 6)));
    reconnectAttempt += 1;
    setStatus('reconnecting', reason || null);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (stopped) return;
      void connectOnce().catch((err) => {
        if (!stopped) scheduleReconnect(err);
      });
    }, delay);
    reconnectTimer.unref?.();
  }

  async function handleRawFrame(socket, rawData) {
    const text =
      typeof rawData === 'string'
        ? rawData
        : rawData instanceof ArrayBuffer
          ? Buffer.from(rawData).toString('utf8')
          : Buffer.isBuffer(rawData)
            ? rawData.toString('utf8')
            : String(rawData ?? '');

    let frame;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object') return;

    const frameType = String(frame.type || '').toUpperCase();
    const headers = frame.headers && typeof frame.headers === 'object' ? frame.headers : {};
    const topic = String(headers.topic || '');
    const messageId = headers.messageId || '';

    if (frameType === 'SYSTEM') {
      if (topic === 'ping') {
        lastPingAt = new Date(now()).toISOString();
        safeSend(socket, {
          code: 200,
          headers,
          message: 'OK',
          data: frame.data ?? '',
        });
        return;
      }
      if (topic === 'disconnect') {
        try {
          socket.close(1000, 'server_disconnect');
        } catch {
          // ignore close error
        }
        return;
      }
      return;
    }

    let parsedData = frame.data;
    if (typeof frame.data === 'string' && frame.data.trim()) {
      try {
        parsedData = JSON.parse(frame.data);
      } catch {
        parsedData = frame.data;
      }
    }

    lastEventAt = new Date(now()).toISOString();

    try {
      if (frameType === 'CALLBACK') {
        let callbackResponse = { ok: true };
        if (typeof onCallback === 'function') {
          const out = await onCallback(parsedData, frame);
          if (out !== undefined) callbackResponse = out;
        }
        safeSend(socket, {
          code: 200,
          headers: {
            contentType: 'application/json',
            messageId,
          },
          message: 'OK',
          data: JSON.stringify({ response: callbackResponse }),
        });
        return;
      }

      if (frameType === 'EVENT') {
        if (typeof onEvent === 'function') {
          await onEvent(parsedData, frame);
        }
        safeSend(socket, {
          code: 200,
          headers: {
            contentType: 'application/json',
            messageId,
          },
          message: 'OK',
          data: JSON.stringify({ status: 'SUCCESS', message: 'ok' }),
        });
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      safeSend(socket, {
        code: 500,
        headers: {
          contentType: 'application/json',
          messageId,
        },
        message: 'INTERNAL_ERROR',
        data: JSON.stringify({ status: 'LATER', message: lastError }),
      });
    }
  }

  async function connectOnce() {
    if (stopped) return getStatus();
    if (typeof WebSocketImpl !== 'function') {
      const err = new Error('当前 Node.js 运行时不支持内置 WebSocket（需要 Node.js >= 22）');
      setStatus('error', err);
      throw err;
    }

    setStatus(reconnectAttempt > 0 ? 'reconnecting' : 'connecting', null);
    const { wsUrl } = await client.openStreamConnection({ subscriptions });
    if (stopped) return getStatus();

    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = new WebSocketImpl(wsUrl);
      ws = socket;

      const onOpen = () => {
        reconnectAttempt = 0;
        if (!startedAt) startedAt = new Date(now()).toISOString();
        setStatus('connected', null);
        if (!settled) {
          settled = true;
          resolve(getStatus());
        }
      };

      const onMessage = (event) => {
        const data = event && typeof event === 'object' && 'data' in event ? event.data : event;
        void handleRawFrame(socket, data);
      };

      const onError = (event) => {
        const err =
          event?.error instanceof Error
            ? event.error
            : new Error(event?.message || '钉钉 Stream WebSocket 连接异常');
        lastError = err.message;
        if (!settled) {
          settled = true;
          setStatus('error', err);
          reject(err);
        }
      };

      const onClose = () => {
        if (ws === socket) ws = null;
        if (!settled) {
          settled = true;
          const err = new Error('钉钉 Stream WebSocket 握手未完成即关闭');
          setStatus('error', err);
          reject(err);
          return;
        }
        if (!stopped) {
          scheduleReconnect('stream_disconnected');
        }
      };

      if (typeof socket.addEventListener === 'function') {
        socket.addEventListener('open', onOpen);
        socket.addEventListener('message', onMessage);
        socket.addEventListener('error', onError);
        socket.addEventListener('close', onClose);
      } else if (typeof socket.on === 'function') {
        socket.on('open', onOpen);
        socket.on('message', onMessage);
        socket.on('error', onError);
        socket.on('close', onClose);
      } else {
        socket.onopen = onOpen;
        socket.onmessage = onMessage;
        socket.onerror = onError;
        socket.onclose = onClose;
      }
    });
  }

  async function start() {
    stopped = false;
    if (pendingStart) return pendingStart;
    pendingStart = connectOnce().finally(() => {
      pendingStart = null;
    });
    return pendingStart;
  }

  async function stop() {
    stopped = true;
    clearReconnectTimer();
    const activeSocket = ws;
    ws = null;
    if (activeSocket) {
      try {
        activeSocket.close(1000, 'shutdown');
      } catch {
        // ignore close error
      }
    }
    setStatus('stopped', null);
    await sleep(0);
    return getStatus();
  }

  return {
    start,
    stop,
    getStatus,
    handleRawFrame: (raw) => handleRawFrame(ws, raw),
  };
}
