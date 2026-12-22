import { createHash } from 'node:crypto';

const apiOrigin = 'https://open.feishu.cn';
const DEFAULT_PAGE_SIZE = 50;
const AUTH_ERROR_CODES = new Set([99991661, 99991663, 99991664, 99991668, 99991671]);
const RATE_LIMIT_CODES = new Set([99991400, 99991403]);
const REVOKED_ERROR_CODES = new Set([99991672, 99991665, 230002, 230006, 10003]);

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

class FeishuApiError extends Error {
  constructor(message, { status = null, code = null, retryable = false, rateLimited = false, tokenInvalid = false, revoked = false } = {}) {
    super(message);
    this.name = 'FeishuApiError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.rateLimited = rateLimited;
    this.tokenInvalid = tokenInvalid;
    this.revoked = revoked;
  }
}

export function feishuClient({
  appId,
  appSecret,
  baseUrl = apiOrigin,
  fetchRequest = fetch,
  maxMessages = Infinity,
  pageSize = DEFAULT_PAGE_SIZE,
  maxRetries = 4,
  baseRetryMs = 200,
  maxRetryMs = 10_000,
  requestTimeoutMs = 8_000,
  sleep = defaultSleep,
} = {}) {
  const resolvedOrigin = String(baseUrl || apiOrigin).trim().replace(/\/+$/, '') || apiOrigin;
  let token;
  let pendingToken;

  async function rawFetch(path, { body, query, accessToken } = {}) {
    const url = new URL(path, resolvedOrigin);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value != null) url.searchParams.set(key, String(value));
    }
    const response = await fetchRequest(url, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(body && { 'Content-Type': 'application/json; charset=utf-8' }),
        ...(accessToken && { Authorization: `Bearer ${accessToken}` }),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(requestTimeoutMs),
    });

    let result = null;
    try {
      result = await response.json();
    } catch {
      result = null;
    }

    const apiCode = result && result.code !== undefined ? Number(result.code) : null;
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'));
      const is429 = response.status === 429 || (apiCode !== null && RATE_LIMIT_CODES.has(apiCode));
      const is5xx = response.status >= 500;
      const is401 = response.status === 401 || (apiCode !== null && AUTH_ERROR_CODES.has(apiCode));
      const isRevoked = response.status === 403 || (apiCode !== null && REVOKED_ERROR_CODES.has(apiCode));
      const err = new FeishuApiError(
        `飞书接口 HTTP ${response.status}${apiCode !== null ? ` (code ${apiCode})` : ''}`,
        {
          status: response.status,
          code: apiCode,
          retryable: is429 || is5xx,
          rateLimited: is429,
          tokenInvalid: is401,
          revoked: isRevoked,
        },
      );
      err.retryAfterMs = retryAfterMs;
      throw err;
    }

    if (!result || result.code !== 0) {
      const isTokenErr = apiCode !== null && AUTH_ERROR_CODES.has(apiCode);
      const isRateLimit = apiCode !== null && RATE_LIMIT_CODES.has(apiCode);
      const isRevoked = apiCode !== null && REVOKED_ERROR_CODES.has(apiCode);
      throw new FeishuApiError(`飞书接口错误 ${Number(result?.code) || '未知'}`, {
        status: response.status,
        code: apiCode,
        retryable: isRateLimit,
        rateLimited: isRateLimit,
        tokenInvalid: isTokenErr,
        revoked: isRevoked,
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
        const isTransientNetwork = !(error instanceof FeishuApiError);
        const retryable = error instanceof FeishuApiError ? error.retryable : isTransientNetwork;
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
    if (forceRefresh) {
      token = undefined;
    }
    if (!pendingToken) {
      pendingToken = requestWithRetry('/open-apis/auth/v3/tenant_access_token/internal', () => ({
        body: { app_id: appId, app_secret: appSecret },
      })).then((result) => {
        const value = result.tenant_access_token;
        const validFor = Number(result.expire);
        if (!value || !Number.isFinite(validFor) || validFor <= 0) {
          throw new Error('飞书未返回有效的应用令牌');
        }
        token = { value, expiresAt: Date.now() + validFor * 1_000 };
        return value;
      }).finally(() => {
        pendingToken = undefined;
      });
    }
    return pendingToken;
  }

  async function getAccessToken(forceRefresh = false) {
    if (!forceRefresh && token && token.expiresAt - Date.now() >= 60_000) {
      return token.value;
    }
    return authorize(forceRefresh);
  }

  async function onBehalfOfApp(path, options) {
    for (let authAttempt = 0; authAttempt < 2; authAttempt += 1) {
      const accessToken = await getAccessToken(authAttempt > 0);
      try {
        return await requestWithRetry(path, () => ({ ...options, accessToken }));
      } catch (error) {
        if (error instanceof FeishuApiError && error.tokenInvalid && authAttempt === 0) {
          token = undefined;
          continue;
        }
        throw error;
      }
    }
  }

  async function getBotInfo() {
    const result = await onBehalfOfApp('/open-apis/bot/v3/info');
    return result.bot || null;
  }

  return {
    authorize,
    getBotInfo,

    async readBotOpenId() {
      const id = (await getBotInfo())?.open_id;
      if (!id) throw new Error('飞书未返回机器人 Open ID，请检查应用的机器人能力');
      return id;
    },

    async getTenantInfo() {
      const result = await onBehalfOfApp('/open-apis/tenant/v2/tenant/query');
      const tenant = result.data?.tenant || result.tenant || null;
      if (!tenant) return null;
      return {
        name: tenant.name || null,
        displayName: tenant.display_name || null,
        tenantKey: tenant.tenant_key || null,
      };
    },

    async getUserInfo(userId, userIdType = 'open_id') {
      if (!userId) return null;
      try {
        const result = await onBehalfOfApp(`/open-apis/contact/v3/users/${encodeURIComponent(userId)}`, {
          query: { user_id_type: userIdType },
        });
        return result.data?.user || null;
      } catch (error) {
        // External chat members or missing contact directory scope cannot be resolved via contact API
        if (error instanceof FeishuApiError && (error.revoked || error.status === 404 || error.status === 400)) {
          return null;
        }
        throw error;
      }
    },

    async getChatInfo(chatId) {
      if (!chatId) return null;
      const result = await onBehalfOfApp(`/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`, {
        query: { user_id_type: 'open_id' },
      });
      return result.data?.chat || result.data || null;
    },

    async listChats({ pageSize: chatPageSize = 50, maxChats = 200 } = {}) {
      const chats = [];
      let pageToken;
      let pagesFetched = 0;
      const clampedPageSize = Math.min(Math.max(Number(chatPageSize) || 50, 1), 100);
      do {
        const { data } = await onBehalfOfApp('/open-apis/im/v1/chats', {
          query: {
            user_id_type: 'open_id',
            page_size: clampedPageSize,
            ...(pageToken ? { page_token: pageToken } : {}),
          },
        });
        const items = Array.isArray(data?.items) ? data.items : [];
        pagesFetched += 1;
        for (const item of items) {
          if (!item?.chat_id) continue;
          chats.push({
            chatId: String(item.chat_id),
            name: String(item.name || item.chat_id).trim(),
            description: String(item.description || '').trim(),
            external: Boolean(item.external),
            chatStatus: item.chat_status || 'normal',
          });
          if (chats.length >= maxChats) {
            return { chats, hasMore: Boolean(data?.has_more), pagesFetched };
          }
        }
        if (!data?.has_more || !data?.page_token || data.page_token === pageToken || items.length === 0) {
          return { chats, hasMore: false, pagesFetched };
        }
        pageToken = data.page_token;
      } while (pageToken);
      return { chats, hasMore: false, pagesFetched };
    },

    async getWikiNode(token) {
      if (!token) return null;
      const result = await onBehalfOfApp('/open-apis/wiki/v2/spaces/get_node', {
        query: { token },
      });
      return result.data?.node || null;
    },

    async getDriveMetadata(docToken, docType) {
      if (!docToken || !docType) return null;
      const result = await onBehalfOfApp('/open-apis/drive/v1/metas/batch_query', {
        body: {
          request_docs: [{ doc_token: docToken, doc_type: docType }],
          with_url: true,
        },
      });
      const metas = result.data?.metas;
      return Array.isArray(metas) ? metas[0] || null : null;
    },

    async readHistory(chatId, window, readOptions = {}) {
      const limit = readOptions.maxMessages ?? maxMessages;
      const sortType = readOptions.sortType || 'ByCreateTimeDesc';
      const messages = [];
      let scanned = 0;
      let pagesFetched = 0;
      let pageToken;

      try {
        do {
          const { data } = await onBehalfOfApp('/open-apis/im/v1/messages', {
            query: {
              container_id_type: 'chat',
              container_id: chatId,
              start_time: Math.floor(window.startMs / 1_000),
              end_time: Math.ceil(window.endMs / 1_000),
              sort_type: sortType,
              page_size: readOptions.pageSize ?? pageSize,
              page_token: pageToken,
              ...(readOptions.withSenderName ? { with_sender_name: true } : {}),
            },
          });

          if (!data || !Array.isArray(data.items ?? []) || typeof data.has_more !== 'boolean') {
            throw new Error('飞书未返回可用的群消息列表');
          }
          pagesFetched += 1;
          const page = data.items ?? [];
          const remaining = Number.isFinite(limit) ? Math.max(0, limit - scanned) : page.length;
          messages.push(...page.slice(0, remaining).filter((item) => item.chat_id === chatId));
          scanned += page.length;

          if (!data.has_more) {
            return { messages, partial: Number.isFinite(limit) && scanned > limit, pagesFetched };
          }
          if (Number.isFinite(limit) && scanned >= limit) {
            return { messages, partial: true, pagesFetched };
          }
          if (!data.page_token || pageToken === data.page_token || !page.length) {
            throw new Error('飞书群消息分页中断');
          }
          pageToken = data.page_token;
        } while (pageToken);

        return { messages, partial: false, pagesFetched };
      } catch (error) {
        if (error && typeof error === 'object') {
          error.partialPagesFetched = pagesFetched;
          error.partialMessagesCount = messages.length;
        }
        throw error;
      }
    },

    async downloadMessageResource(messageId, fileKey, type = 'file') {
      if (!messageId || !fileKey) return null;
      const accessToken = await getAccessToken(false);
      const url = new URL(
        `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}`,
        resolvedOrigin,
      );
      url.searchParams.set('type', String(type || 'file'));
      const response = await fetchRequest(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(Math.max(requestTimeoutMs, 15_000)),
      });
      if (!response.ok) {
        throw new FeishuApiError(`飞书资源下载失败 HTTP ${response.status}`, {
          status: response.status,
          retryable: response.status === 429 || response.status >= 500,
        });
      }
      const arrayBuf = await response.arrayBuffer();
      return {
        buffer: Buffer.from(arrayBuf),
        contentType: response.headers?.get?.('content-type') || '',
      };
    },

    async reply(messageId, text, kind) {
      const uuid = createHash('sha256').update(`${messageId}:${kind}`).digest('hex').slice(0, 32);
      return onBehalfOfApp(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
        body: { msg_type: 'text', content: JSON.stringify({ text }), uuid },
      });
    },
  };
}
