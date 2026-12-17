import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  describeFeishuDocumentLink,
  extractFeishuDocumentLinks,
  normalizeSourceDisplayText,
} from './shared/source-display.mjs';

const CACHE_DIR = 'document-metadata';
const CACHE_VERSION = 1;
const DEFAULT_SUCCESS_TTL_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_FAILURE_TTL_MS = 10 * 60 * 1_000;
const MAX_TITLE_LENGTH = 300;

const DRIVE_DOC_TYPES = {
  wiki: 'wiki',
  docx: 'docx',
  docs: 'doc',
  sheets: 'sheet',
  base: 'bitable',
  file: 'file',
  mindnotes: 'mindnote',
};

function cacheFilename(connectionId, url) {
  return `${createHash('sha256').update(`${connectionId}\n${url}`).digest('hex')}.json`;
}

function normalizeTitle(value) {
  const title = String(value ?? '').replace(/\s+/g, ' ').trim();
  return title ? title.slice(0, MAX_TITLE_LENGTH) : null;
}

function normalizeHttpUrl(value) {
  try {
    const parsed = new URL(String(value ?? ''));
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

function classifyFailure(errors) {
  for (const error of errors) {
    if (!error || typeof error !== 'object') continue;
    if (error.revoked || error.status === 403) return 'permission_or_access_denied';
    if (error.status === 404) return 'not_found_or_no_access';
  }
  return 'unavailable';
}

async function readCachedMetadata(vaultDir, connectionId, url) {
  if (!vaultDir || !connectionId || !url) return null;
  try {
    const raw = await readFile(join(vaultDir, CACHE_DIR, cacheFilename(connectionId, url)), 'utf8');
    const entry = JSON.parse(raw);
    if (
      entry?.version !== CACHE_VERSION ||
      entry.connectionId !== connectionId ||
      entry.url !== url ||
      !['resolved', 'unavailable'].includes(entry.status)
    ) {
      return null;
    }
    return entry;
  } catch {
    return null;
  }
}

async function writeCachedMetadata(vaultDir, entry) {
  if (!vaultDir) return;
  const directory = join(vaultDir, CACHE_DIR);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, cacheFilename(entry.connectionId, entry.url));
  const temporary = `${target}.tmp.${randomUUID()}`;
  try {
    await writeFile(temporary, `${JSON.stringify(entry, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, target);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

function presentLink(link, entry = null) {
  return {
    url: link.url,
    label: entry?.label || link.label,
    host: link.host,
    kind: link.kind || entry?.kind || null,
    status: entry?.status || 'unavailable',
    title: entry?.title || null,
    documentType: entry?.documentType || null,
    canonicalUrl: entry?.canonicalUrl || null,
    resolvedAt: entry?.resolvedAt || null,
  };
}

async function fetchDocumentMetadata(client, link, nowMs) {
  const errors = [];
  let documentType = DRIVE_DOC_TYPES[link.kind] || null;

  if (link.kind === 'wiki' && typeof client.getWikiNode === 'function') {
    try {
      const node = await client.getWikiNode(link.token);
      const title = normalizeTitle(node?.title);
      if (title) {
        return {
          status: 'resolved',
          title,
          documentType: node?.obj_type || 'wiki',
          canonicalUrl: null,
          resolvedAt: new Date(nowMs).toISOString(),
          source: 'wiki',
        };
      }
    } catch (error) {
      errors.push(error);
    }
  }

  if (documentType && typeof client.getDriveMetadata === 'function') {
    try {
      const meta = await client.getDriveMetadata(link.token, documentType);
      const title = normalizeTitle(meta?.title);
      if (title) {
        return {
          status: 'resolved',
          title,
          documentType: meta?.doc_type || documentType,
          canonicalUrl: normalizeHttpUrl(meta?.url),
          resolvedAt: new Date(nowMs).toISOString(),
          source: 'drive_metadata',
        };
      }
    } catch (error) {
      errors.push(error);
    }
  }

  return {
    status: 'unavailable',
    title: null,
    documentType,
    canonicalUrl: null,
    resolvedAt: new Date(nowMs).toISOString(),
    reason: errors.length ? classifyFailure(errors) : 'title_not_returned',
  };
}

function isFresh(entry, nowMs, successTtlMs, failureTtlMs) {
  const resolvedAt = Date.parse(entry?.resolvedAt || '');
  if (!Number.isFinite(resolvedAt)) return false;
  const ageMs = nowMs - resolvedAt;
  if (ageMs < 0) return false;
  return ageMs < (entry.status === 'resolved' ? successTtlMs : failureTtlMs);
}

/**
 * Resolve and cache titles/metadata for Feishu document links embedded in messages.
 * Cache files live beside the evidence vault and never modify source versions or hashes.
 */
export function createFeishuDocumentTitleResolver({
  vaultDir = null,
  now = Date.now,
  successTtlMs = DEFAULT_SUCCESS_TTL_MS,
  failureTtlMs = DEFAULT_FAILURE_TTL_MS,
} = {}) {
  const inFlight = new Map();

  async function clientFor({ client, clientProvider, connectionId }) {
    if (client) return client;
    if (typeof clientProvider !== 'function') return null;
    try {
      return await clientProvider(connectionId);
    } catch {
      return null;
    }
  }

  async function resolveOne({ connectionId, link, client, clientProvider, force }) {
    const cached = force ? null : await readCachedMetadata(vaultDir, connectionId, link.url);
    if (cached && isFresh(cached, now(), successTtlMs, failureTtlMs)) {
      return presentLink(link, cached);
    }

    const activeClient = await clientFor({ client, clientProvider, connectionId });
    const hasWikiReader = typeof activeClient?.getWikiNode === 'function';
    const hasDriveReader = typeof activeClient?.getDriveMetadata === 'function';
    if (!link.token || (!hasWikiReader && !hasDriveReader)) return presentLink(link, cached);

    const strategy = {
      getWikiNode: hasWikiReader ? activeClient.getWikiNode.bind(activeClient) : null,
      getDriveMetadata: hasDriveReader ? activeClient.getDriveMetadata.bind(activeClient) : null,
    };
    const metadata = await fetchDocumentMetadata(strategy, link, now());
    const entry = {
      version: CACHE_VERSION,
      connectionId,
      url: link.url,
      label: link.label,
      host: link.host,
      kind: link.kind,
      ...metadata,
    };
    await writeCachedMetadata(vaultDir, entry).catch(() => {});
    return presentLink(link, entry);
  }

  async function resolveLinks({
    connectionId,
    text,
    client = null,
    clientProvider = null,
    force = false,
  }) {
    const links = extractFeishuDocumentLinks(normalizeSourceDisplayText(text))
      .map((link) => describeFeishuDocumentLink(link.url))
      .filter(Boolean);
    if (!connectionId || links.length === 0) return links.map((link) => presentLink(link));

    return Promise.all(links.map(async (link) => {
      const key = `${connectionId}\n${link.url}`;
      let pending = inFlight.get(key);
      if (!pending) {
        pending = resolveOne({ connectionId, link, client, clientProvider, force })
          .finally(() => inFlight.delete(key));
        inFlight.set(key, pending);
      }
      return pending;
    }));
  }

  return {
    resolveLinks,
    readCached: (connectionId, url) => readCachedMetadata(vaultDir, connectionId, url),
  };
}
