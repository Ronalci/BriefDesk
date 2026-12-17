import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { mapWithConcurrency } from '../db/store/shared.mjs';
import { httpUrl, isPrivateOrReservedIp, monitoringWindow, validatePublicFeedUrl } from './store.mjs';

export { isPrivateOrReservedIp, validatePublicFeedUrl };

const ENTITY = /&(#x[\da-f]+|#\d+|[a-z]+);/gi;
const ENTITIES = { amp: '&', apos: "'", quot: '"', gt: '>', lt: '<', nbsp: ' ', ndash: '–', mdash: '—' };
const MAX_FEED_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const NS_NONE = '';
const NS_ATOM = 'http://www.w3.org/2005/Atom';
const NS_CONTENT = 'http://purl.org/rss/1.0/modules/content/';
const NS_DC = 'http://purl.org/dc/elements/1.1/';
const NS_THR = 'http://purl.org/syndication/thread/1.0';
const NS_FEEDBURNER = 'http://rssnamespace.org/feedburner/ext/1.0';
const NS_FEEDBURNER_HTTPS = 'https://rssnamespace.org/feedburner/ext/1.0';
const FEEDBURNER_NAMESPACES = [NS_FEEDBURNER, NS_FEEDBURNER_HTTPS];

class SsrfBlockedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SsrfBlockedError';
    this.code = 'ssrf_blocked';
  }
}

export async function validateFeedEgress(urlValue, { lookup, enforceDnsCheck = false } = {}) {
  let url;
  try {
    url = validatePublicFeedUrl(urlValue);
  } catch (error) {
    throw new SsrfBlockedError(error instanceof Error ? error.message : String(error));
  }

  const rawHost = url.hostname.toLowerCase();
  const unbracketed = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  const host = unbracketed.replace(/\.+$/, '');
  const hostWithoutZone = unbracketed.split('%')[0];

  if (enforceDnsCheck && !isIP(hostWithoutZone)) {
    const lookupFn = lookup ?? dnsLookup;
    const rawRecords = await lookupFn(host, { all: true });
    const records = Array.isArray(rawRecords) ? rawRecords : rawRecords ? [rawRecords] : [];
    const addresses = records
      .map((entry) => (typeof entry === 'string' ? entry : entry?.address))
      .filter((addr) => typeof addr === 'string' && addr.trim().length > 0);
    if (!addresses.length) {
      throw new SsrfBlockedError(`DNS resolution returned no addresses for host: ${host}`);
    }
    for (const addr of addresses) {
      const cleaned = addr.trim().replace(/^\[|\]$/g, '').split('%')[0];
      if (!isIP(cleaned) || isPrivateOrReservedIp(cleaned)) {
        throw new SsrfBlockedError(`Blocked private or reserved resolved IP ${addr} for host ${host}`);
      }
    }
  }

  return url;
}

function decodeEntities(text) {
  return text.replace(ENTITY, (match, name) => {
    const key = name.toLowerCase();
    if (Object.hasOwn(ENTITIES, key)) return ENTITIES[key];
    if (!key.startsWith('#')) return match;
    const hex = key.startsWith('#x');
    const code = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
      ? String.fromCodePoint(code) : '\uFFFD';
  });
}

function compact(text) {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
}

function htmlText(markup) {
  return compact(decodeEntities(markup
    .replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(?:p|br|li|div|h[1-6]|tr|td)\b[^>]*>/gi, ' ')
    .replace(/<\/?[a-z][^>]*>/gi, '')));
}

function readXml(xml, base) {
  const document = {
    children: [],
    base,
    nsMap: { '': NS_NONE, xml: 'http://www.w3.org/XML/1998/namespace' },
  };
  const stack = [document];
  const token = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([a-z_][\w.:-]*)((?:\s+[a-z_][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|[^<]+/giy;
  const attribute = /([a-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  while (token.lastIndex < xml.length) {
    const match = token.exec(xml);
    if (!match) throw new Error('XML 标签格式有误或包含不支持的声明');
    const [raw, close, name, attrs, selfClosing] = match;
    const parent = stack.at(-1);
    if (!name) {
      if (parent === document && raw.trim() && !raw.startsWith('<?') && !raw.startsWith('<!--')) {
        throw new Error('XML 根元素外存在内容');
      }
      continue;
    }
    if (close) {
      if (parent.name !== name || attrs || selfClosing) throw new Error('XML 标签未正确闭合');
      parent.end = match.index;
      stack.pop();
      continue;
    }
    const attributes = Object.fromEntries([...attrs.matchAll(attribute)].map(([, key, a, b]) => [
      key.toLowerCase(), decodeEntities(a ?? b),
    ]));
    const nsMap = { ...parent.nsMap };
    for (const [key, value] of Object.entries(attributes)) {
      if (key === 'xmlns') {
        nsMap[''] = value.trim();
      } else if (key.startsWith('xmlns:')) {
        const nsPrefix = key.slice(6);
        if (nsPrefix) nsMap[nsPrefix] = value.trim();
      }
    }
    const colonIdx = name.indexOf(':');
    let prefix = '';
    let localName = name.toLowerCase();
    let namespaceUri = nsMap[''] ?? NS_NONE;
    if (colonIdx !== -1) {
      prefix = name.slice(0, colonIdx).toLowerCase();
      localName = name.slice(colonIdx + 1).toLowerCase();
      namespaceUri = Object.hasOwn(nsMap, prefix) ? nsMap[prefix] : null;
    }
    const node = {
      name,
      prefix,
      localName,
      namespaceUri,
      nsMap,
      attributes,
      base: httpUrl(attributes['xml:base'], parent.base)?.href ?? parent.base,
      children: [],
      start: token.lastIndex,
      end: token.lastIndex,
    };
    parent.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  if (stack.length !== 1 || document.children.length !== 1) throw new Error('XML 缺少完整的根元素');
  return document.children[0];
}

function matchesNs(node, allowedNamespaces) {
  return node.namespaceUri !== null && allowedNamespaces.includes(node.namespaceUri);
}

function childInNs(node, specs) {
  for (const [name, allowed] of specs) {
    const result = node.children.find((entry) => entry.localName === name && matchesNs(entry, allowed));
    if (result) return result;
  }
  return null;
}

function xmlContent(xml, node) {
  if (!node) return '';
  return xml.slice(node.start, node.end).replace(
    /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|&(?:#x[\da-f]+|#\d+|[a-z]+);/gi,
    (value, cdata) => cdata ?? (value.startsWith('<!--') ? '' : decodeEntities(value)),
  ).trim();
}

function xmlLink(node, format, ...relations) {
  const allowedNs = format === 'atom' ? [NS_ATOM, NS_NONE] : [NS_ATOM];
  const link = node.children.find((entry) => entry.localName === 'link'
    && matchesNs(entry, allowedNs)
    && entry.attributes.href
    && relations.includes((entry.attributes.rel || 'alternate').toLowerCase()));
  return link ? httpUrl(link.attributes.href, link.base)?.href ?? null : null;
}

function linkedOriginal(markup, base) {
  const links = new Set();
  const anchor = /<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi;
  for (const [, a, b, c, label] of markup.matchAll(anchor)) {
    if (!/原公告|官网公告|公告原文|^原文$|official (?:filing|announcement)|original (?:source|post|announcement|article)/i.test(htmlText(label))) {
      continue;
    }
    const url = httpUrl(decodeEntities(a ?? b ?? c), base);
    if (url) links.add(url.href);
  }
  return links.size === 1 ? [...links][0] : null;
}

const KIND_HINTS = {
  original: 'original', 原创: 'original',
  repost: 'repost', reshare: 'repost', syndicated: 'repost', 转载: 'repost', 转述: 'repost', 转发: 'repost',
  comment: 'comment', 评论: 'comment',
  reply: 'reply', 回复: 'reply',
};

function kindHint(value) {
  const key = compact(value).toLowerCase();
  return Object.hasOwn(KIND_HINTS, key) ? KIND_HINTS[key] : null;
}

function withDateAndId(item, published, updated) {
  const date = typeof published === 'string' ? Date.parse(published) : NaN;
  const update = typeof updated === 'string' ? Date.parse(updated) : NaN;
  const dateBasis = Number.isFinite(date) ? 'published' : Number.isFinite(update) ? 'updated' : null;
  const publishedAt = dateBasis ? new Date(dateBasis === 'published' ? date : update).toISOString() : null;
  const nativeId = compact(item.nativeId) || item.url || createHash('sha256')
    .update(JSON.stringify([publishedAt, item.title, item.text])).digest('hex');
  return { ...item, nativeId, publishedAt, dateBasis };
}

function xmlItem(xml, node, format) {
  const stdNs = format === 'rss' ? [NS_NONE] : [NS_ATOM, NS_NONE];
  const readNs = (specs) => {
    for (const [name, allowed] of specs) {
      const value = xmlContent(xml, childInNs(node, [[name, allowed]]));
      if (value) return value;
    }
    return '';
  };
  const markup = readNs(
    format === 'rss'
      ? [['encoded', [NS_CONTENT]], ['description', [NS_NONE]], ['summary', [NS_ATOM, NS_NONE]]]
      : [['content', [NS_ATOM, NS_NONE]], ['summary', [NS_ATOM, NS_NONE]]],
  );
  const guid = childInNs(node, [['guid', [NS_NONE]]]);
  const rssLink = format === 'rss'
    ? node.children.find((entry) => entry.localName === 'link' && entry.namespaceUri === NS_NONE && !entry.attributes.href)
    : null;
  const origLink = readNs([['origlink', FEEDBURNER_NAMESPACES]]);
  const url = httpUrl(origLink, node.base)?.href
    ?? httpUrl(xmlContent(xml, rssLink), rssLink?.base)?.href
    ?? xmlLink(node, format, 'alternate')
    ?? (guid?.attributes.ispermalink !== 'false' ? httpUrl(xmlContent(xml, guid))?.href : null)
    ?? null;
  const reply = childInNs(node, [['in-reply-to', [NS_THR]]]);
  const replyToUrl = httpUrl(reply?.attributes.href ?? reply?.attributes.ref, reply?.base)?.href
    ?? xmlLink(node, format, 'in-reply-to');
  const categoryKinds = node.children
    .filter((entry) => entry.localName === 'category' && matchesNs(entry, stdNs))
    .map((entry) => kindHint(entry.attributes.term ?? xmlContent(xml, entry)));
  const nativeId = readNs(
    format === 'rss'
      ? [['guid', [NS_NONE]], ['id', [NS_ATOM]]]
      : [['id', [NS_ATOM, NS_NONE]], ['guid', [NS_NONE]]],
  );
  return withDateAndId({
    nativeId,
    url,
    title: htmlText(readNs([['title', stdNs]])),
    text: htmlText(markup),
    kindHint: kindHint(readNs([['kind', stdNs], ['type', stdNs]])) ?? categoryKinds.find(Boolean) ?? (reply ? 'reply' : null),
    originalUrl: httpUrl(readNs([
      ['originalurl', stdNs],
      ['original_url', stdNs],
      ['originallink', stdNs],
    ]), node.base)?.href
      ?? xmlLink(node, format, 'original', 'repost-of', 'via') ?? linkedOriginal(markup, node.base),
    replyToUrl,
  },
  readNs([['pubdate', [NS_NONE]], ['published', [NS_ATOM, NS_NONE]], ['date', [NS_DC, NS_NONE]]]),
  readNs([['updated', [NS_ATOM, NS_NONE]]]));
}

function jsonItem(item, base) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('JSON Feed 条目格式有误');
  const markup = typeof item.content_html === 'string' ? item.content_html : '';
  const ext = item._briefdesk;
  const hint = kindHint(ext?.kind);
  const externalUrl = httpUrl(item.external_url, base)?.href ?? null;
  return withDateAndId({
    nativeId: item.id,
    url: httpUrl(item.url, base)?.href ?? null,
    title: compact(item.title),
    text: compact(item.content_text) || htmlText(markup) || compact(item.summary),
    kindHint: hint,
    externalUrl,
    originalUrl: httpUrl(ext?.original_url, base)?.href
      ?? (hint === 'repost' ? externalUrl : null) ?? linkedOriginal(markup, base),
    replyToUrl: httpUrl(ext?.reply_to_url, base)?.href ?? null,
  }, item.date_published, item.date_modified);
}

export function parseMonitoringFeed(body, { url } = {}) {
  const content = body.trim();
  if (content.startsWith('{')) {
    const feed = JSON.parse(content);
    if (!['https://jsonfeed.org/version/1', 'https://jsonfeed.org/version/1.1'].includes(feed.version)
      || !Array.isArray(feed.items)) throw new Error('JSON Feed 缺少有效的 version 或 items');
    return { format: 'json', hasNextPage: Boolean(feed.next_url), items: feed.items.map((item) => jsonItem(item, url)) };
  }
  const root = readXml(content, url);
  const channel = root.localName === 'rss' && root.namespaceUri === NS_NONE
    ? childInNs(root, [['channel', [NS_NONE]]])
    : null;
  if (channel) {
    return {
      format: 'rss',
      hasNextPage: Boolean(xmlLink(channel, 'rss', 'next')),
      items: channel.children
        .filter((node) => node.localName === 'item' && node.namespaceUri === NS_NONE)
        .map((node) => xmlItem(content, node, 'rss')),
    };
  }
  if (root.localName === 'feed' && matchesNs(root, [NS_ATOM, NS_NONE])) {
    return {
      format: 'atom',
      hasNextPage: Boolean(xmlLink(root, 'atom', 'next')),
      items: root.children
        .filter((node) => node.localName === 'entry' && matchesNs(node, [NS_ATOM, NS_NONE]))
        .map((node) => xmlItem(content, node, 'atom')),
    };
  }
  throw new Error('来源未返回 RSS、Atom 或 JSON Feed');
}

function normalized(text) {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function termPattern(term) {
  const value = normalized(term);
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const begin = /^[a-z\d]/.test(value) ? '(?<![a-z\\d])' : '';
  const end = /[a-z\d]$/.test(value) ? '(?![a-z\\d])' : '';
  return new RegExp(begin + escaped + end);
}

export function createSubscriptionMatcher(subscription) {
  const main = [subscription.brand ?? subscription.name, ...subscription.aliases].map(termPattern);
  const excludes = subscription.excludeTerms.map(termPattern);
  const competitors = subscription.competitors.map(({ name, aliases }) => ({
    name, terms: [name, ...aliases].map(termPattern),
  }));
  return (item) => {
    const text = normalized(item.title + ' ' + item.text);
    if (excludes.some((term) => term.test(text))) return { matched: false, subjects: [] };
    const mainMatched = main.some((term) => term.test(text));
    const subjects = competitors.filter(({ terms }) => terms.some((term) => term.test(text)))
      .map(({ name }) => ({ type: 'competitor', name }));
    if (mainMatched && subscription.brand) subjects.push({ type: 'own', name: subscription.brand });
    return { matched: mainMatched || subjects.length > 0, subjects };
  };
}

function retryAfter(value, nowMs) {
  if (!value) return null;
  const date = /^\d+$/.test(value.trim()) ? nowMs + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(date) && Math.abs(date) <= 8.64e15 ? date : null;
}

async function requestFeed(url, options) {
  const { fetchRequest, now, sleep, maxRetries, maxRetryDelayMs, timeoutMs, lookup, enforceDnsCheck } = options;
  const shouldCheckDns = Boolean(enforceDnsCheck || lookup || fetchRequest === fetch);
  for (let attempts = 1; ; attempts += 1) {
    let retry = true;
    let reason;
    let retryDelay = 0;
    try {
      let currentUrl = url;
      let hops = 0;
      while (true) {
        const validated = await validateFeedEgress(currentUrl, { lookup, enforceDnsCheck: shouldCheckDns });
        const response = await fetchRequest(validated.href, {
          headers: { accept: 'application/rss+xml, application/atom+xml, application/feed+json, application/xml, application/json, text/xml' },
          signal: AbortSignal.timeout(timeoutMs),
          redirect: 'manual',
        });

        if (REDIRECT_STATUSES.has(response.status)) {
          const location = response.headers?.get('location');
          await response.body?.cancel().catch(() => {});
          if (!location) {
            retry = false;
            reason = {
              code: 'invalid_redirect',
              message: `HTTP ${response.status} 缺少 Location 头`,
              httpStatus: response.status,
            };
            break;
          }
          if (hops >= MAX_REDIRECTS) {
            retry = false;
            reason = {
              code: 'too_many_redirects',
              message: `重定向次数超过上限 (${MAX_REDIRECTS})`,
              httpStatus: response.status,
            };
            break;
          }
          const nextUrl = httpUrl(location, validated.href);
          if (!nextUrl) {
            throw new SsrfBlockedError(`Blocked invalid redirect target: ${location}`);
          }
          hops += 1;
          currentUrl = nextUrl.href;
          continue;
        }

        if (response.ok) {
          if (response.url && response.url !== validated.href) {
            await validateFeedEgress(response.url, { lookup, enforceDnsCheck: shouldCheckDns });
          }
          return { response, attempts, finalUrl: response.url || validated.href };
        }

        const { status } = response;
        retry = status === 408 || status === 429 || status >= 500;
        reason = { code: status === 429 ? 'rate_limited' : 'http_error', message: 'HTTP ' + status, httpStatus: status };
        const nowMs = new Date(now()).getTime();
        const retryAt = retryAfter(response.headers?.get('retry-after'), nowMs);
        if (retryAt !== null) {
          reason.retryAt = new Date(retryAt).toISOString();
          retryDelay = retryAt - nowMs;
        }
        await response.body?.cancel().catch(() => {});
        break;
      }
    } catch (error) {
      if (error instanceof SsrfBlockedError || error?.code === 'ssrf_blocked') {
        retry = false;
        reason = { code: 'ssrf_blocked', message: error instanceof Error ? error.message : String(error) };
      } else {
        reason = { code: 'request_failed', message: error instanceof Error ? error.message : String(error) };
      }
    }
    const wait = Math.max(250 * 2 ** (attempts - 1), retryDelay);
    if (!retry || attempts > maxRetries || wait > maxRetryDelayMs) return { attempts, reason };
    await sleep(wait);
  }
}

async function readFeedBody(response) {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_FEED_BYTES) throw new Error('Feed 超过 4 MiB 读取上限');
    return text;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_FEED_BYTES) throw new Error('Feed 超过 4 MiB 读取上限');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  const declared = response.headers?.get('content-type')?.match(/\bcharset\s*=\s*["']?([\w.-]+)/i)?.[1]
    ?? bytes.subarray(0, 200).toString('ascii').match(/^<\?xml\s+[^?]*?encoding\s*=\s*["']([\w.-]+)/i)?.[1];
  const bom = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null;
  return new TextDecoder(bom ?? declared ?? 'utf-8', { fatal: true }).decode(bytes);
}

function inspectSnapshot(feed, source, window, startedAt, match) {
  let oldestPublishedAt = null;
  let undatedCount = 0;
  let updatedOnlyCount = 0;
  const rows = new Map();
  for (const item of feed.items) {
    if (!item.publishedAt) {
      undatedCount += 1;
      continue;
    }
    if (item.dateBasis === 'updated') updatedOnlyCount += 1;
    else if (!oldestPublishedAt || item.publishedAt < oldestPublishedAt) oldestPublishedAt = item.publishedAt;
    if (item.publishedAt >= window.from && item.publishedAt < window.to) {
      rows.set(item.nativeId, { ...item, sourceUrl: source.url, matched: match(item).matched });
    }
  }
  const reasons = [];
  if (startedAt < window.to) reasons.push({ code: 'window_open', message: '采集时窗口尚未结束' });
  if (feed.hasNextPage) reasons.push({ code: 'more_pages', message: '来源还有后续页，本轮仅采集首屏' });
  if (undatedCount || updatedOnlyCount) reasons.push({
    code: 'publication_time_unknown', message: '部分条目的发布时间缺失或仅有更新时间',
  });
  if (!oldestPublishedAt || oldestPublishedAt > window.from) reasons.push({
    code: 'history_unconfirmed', message: '可见发布时间未能确认窗口起点的覆盖',
  });
  const items = [...rows.values()];
  return {
    items,
    status: reasons.length ? 'partial' : 'complete',
    format: feed.format,
    receivedCount: feed.items.length,
    matchedCount: items.filter((item) => item.matched).length,
    oldestPublishedAt,
    undatedCount,
    updatedOnlyCount,
    reasons,
  };
}

async function collectSource(source, window, startedAt, match, options) {
  const { response, attempts, reason, finalUrl } = await requestFeed(source.url, options);
  const result = { ...source, attempts };
  if (!response) return { ...result, status: 'failed', reasons: [reason], items: [] };
  try {
    const feed = parseMonitoringFeed(await readFeedBody(response), { url: finalUrl || response.url || source.url });
    return { ...result, ...inspectSnapshot(feed, source, window, startedAt, match) };
  } catch (error) {
    return { ...result, status: 'failed', reasons: [{ code: 'invalid_feed', message: error.message }], items: [] };
  }
}

export function coverageStatus(sources) {
  if (sources.length && sources.every(({ status }) => status === 'complete')) return 'complete';
  if (sources.some(({ status }) => status === 'complete' || status === 'partial')) return 'partial';
  if (sources.some(({ status }) => status === 'failed')) return 'failed';
  return 'missing';
}

export async function collectMonitoring(store, subscriptionId, {
  fetchRequest = fetch, now = Date.now, sleep = delay, maxRetries = 2,
  maxRetryDelayMs = 30_000, timeoutMs = 15_000, onlyIfDue = false, period, from, to,
  lookup, enforceDnsCheck,
} = {}) {
  const subscription = store.getSubscription(subscriptionId);
  if (!subscription) throw new Error('Monitoring subscription not found');
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) throw new RangeError('Invalid maxRetries');
  if (!Number.isFinite(maxRetryDelayMs) || maxRetryDelayMs < 0) throw new RangeError('Invalid maxRetryDelayMs');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 32 - 1) throw new RangeError('Invalid timeoutMs');
  const startedAt = new Date(now()).toISOString();
  const cadence = Date.parse(startedAt) - Date.parse(monitoringWindow(subscription.frequency, { to: startedAt }).from);
  if (onlyIfDue) {
    const last = store.latestRun(subscriptionId, subscription.revision);
    if (last && Date.parse(last.startedAt) + cadence > Date.parse(startedAt)) {
      return { skipped: true, nextDueAt: new Date(Date.parse(last.startedAt) + cadence).toISOString() };
    }
  }
  const window = monitoringWindow(period ?? subscription.frequency, { from, to: to ?? startedAt });
  const match = createSubscriptionMatcher(subscription);
  const sourceResults = await mapWithConcurrency(
    subscription.sources,
    4,
    (source) =>
      collectSource(source, window, startedAt, match, {
        fetchRequest, now, sleep, maxRetries, maxRetryDelayMs, timeoutMs, lookup, enforceDnsCheck,
      }),
  );
  const sources = [];
  const items = [];
  for (const { items: entries, ...status } of sourceResults) {
    sources.push(status);
    for (const item of entries) items.push(item);
  }
  const run = store.recordRun({ subscriptionId, revision: subscription.revision, ...window, startedAt, sources }, items);
  return {
    ...run,
    status: coverageStatus(sources),
    matchedCount: items.filter((item) => item.matched).length,
    nextDueAt: new Date(Date.parse(startedAt) + cadence).toISOString(),
  };
}
