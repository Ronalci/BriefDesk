import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { withImmediateTransaction } from '../db/schema.mjs';

const DAY_MS = 86_400_000;
const PERIODS = { daily: DAY_MS, weekly: 7 * DAY_MS };
const SENTIMENTS = new Set(['positive', 'neutral', 'negative', 'mixed']);
const MAX_ITEM_REVISIONS = 20;

function parseIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isPrivateOrReservedIpv4([a, b]) {
  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6(ip) {
  const withoutZone = ip.split('%')[0].toLowerCase();
  const halves = withoutZone.split('::');
  if (halves.length > 2) return null;

  const parsePart = (segment) => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4(token);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[\da-f]{1,4}$/.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  const left = parsePart(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;

  const right = parsePart(halves[1]);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function isPrivateOrReservedIpv6(groups) {
  const allZero = groups.every((g) => g === 0);
  if (allZero) return true; // ::/128 unspecified

  const prefixZero6 = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 &&
    groups[3] === 0 && groups[4] === 0 && groups[5] === 0;
  if (prefixZero6) {
    if (groups[6] === 0 && groups[7] === 1) return true; // ::1/128 loopback
    // IPv4-compatible IPv6 ::a.b.c.d
    return isPrivateOrReservedIpv4([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff]);
  }

  // IPv4-mapped IPv6 ::ffff:0:0/96 (e.g. ::ffff:127.0.0.1, ::ffff:169.254.169.254)
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
    return isPrivateOrReservedIpv4([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff]);
  }

  // IPv4-translated ::ffff:0:0:0/96
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0xffff && groups[5] === 0) {
    return isPrivateOrReservedIpv4([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff]);
  }

  // NAT64 well-known prefix 64:ff9b::/96
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
    return isPrivateOrReservedIpv4([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff]);
  }

  // 6to4 2002::/16 embedding IPv4
  if (groups[0] === 0x2002) {
    return isPrivateOrReservedIpv4([groups[1] >> 8, groups[1] & 0xff, groups[2] >> 8, groups[2] & 0xff]);
  }

  if ((groups[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((groups[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((groups[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((groups[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

export function isPrivateOrReservedIp(ip) {
  if (typeof ip !== 'string' || !ip.trim()) return false;
  let cleaned = ip.trim();
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    cleaned = cleaned.slice(1, -1);
  }
  const withoutZone = cleaned.split('%')[0];
  const family = isIP(withoutZone);
  if (family === 4) {
    const octets = parseIpv4(withoutZone);
    return octets ? isPrivateOrReservedIpv4(octets) : true;
  }
  if (family === 6) {
    const groups = parseIpv6(withoutZone);
    return groups ? isPrivateOrReservedIpv6(groups) : true;
  }
  return false;
}

export function validatePublicFeedUrl(value, base) {
  const url = httpUrl(value, base);
  if (!url) throw new TypeError('Expected an HTTP(S) feed URL without credentials');
  const rawHost = url.hostname.toLowerCase();
  const unbracketed = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  const host = unbracketed.replace(/\.+$/, '');
  if (!host) throw new TypeError('Feed URL must specify a valid public host');

  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host === 'local'
    || host.endsWith('.local')
    || host === 'internal'
    || host.endsWith('.internal')
    || host === 'metadata'
    || host === 'metadata.goog'
  ) {
    throw new TypeError(`Blocked private or internal feed host: ${host}`);
  }

  const hostWithoutZone = unbracketed.split('%')[0];
  if (isIP(hostWithoutZone) && isPrivateOrReservedIp(hostWithoutZone)) {
    throw new TypeError(`Blocked private or reserved feed IP: ${hostWithoutZone}`);
  }
  return url;
}

function normalizeContentText(value) {
  return typeof value === 'string' ? value.normalize('NFKC').replace(/\s+/g, ' ').trim() : '';
}

export function computeItemContentHash(item) {
  const payload = JSON.stringify([
    normalizeContentText(item?.title),
    normalizeContentText(item?.text),
  ]);
  return createHash('sha256').update(payload).digest('hex');
}

function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((col) => col.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function monitoringWindow(period, { from, to = Date.now() } = {}) {
  if (!Object.hasOwn(PERIODS, period)) throw new RangeError('Expected daily or weekly');
  const end = new Date(to);
  const start = from === undefined ? new Date(end.getTime() - PERIODS[period]) : new Date(from);
  if (!(start < end)) throw new RangeError('Expected a valid monitoring window with from < to');
  return { from: start.toISOString(), to: end.toISOString() };
}

export function ensureMonitoringSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS monitoring_subscription (
      id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 1,
      config_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS monitoring_run (
      id INTEGER PRIMARY KEY,
      subscription_id TEXT NOT NULL REFERENCES monitoring_subscription(id),
      revision INTEGER NOT NULL,
      window_start TEXT NOT NULL,
      window_end TEXT NOT NULL,
      started_at TEXT NOT NULL,
      sources_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS monitoring_run_window
      ON monitoring_run(subscription_id, revision, window_end, window_start);
    CREATE INDEX IF NOT EXISTS idx_monitoring_run_sub_rev_started
      ON monitoring_run(subscription_id, revision, started_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS monitoring_item (
      id INTEGER PRIMARY KEY,
      subscription_id TEXT NOT NULL REFERENCES monitoring_subscription(id),
      source_url TEXT NOT NULL,
      native_id TEXT NOT NULL,
      published_at TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      item_json TEXT NOT NULL,
      content_hash TEXT NOT NULL DEFAULT '',
      content_revision INTEGER NOT NULL DEFAULT 1,
      previous_content_json TEXT NOT NULL DEFAULT '[]',
      UNIQUE (subscription_id, source_url, native_id)
    );
    CREATE INDEX IF NOT EXISTS monitoring_item_window
      ON monitoring_item(subscription_id, published_at);

    CREATE TABLE IF NOT EXISTS monitoring_review (
      item_id INTEGER PRIMARY KEY REFERENCES monitoring_item(id),
      correction_json TEXT NOT NULL,
      reviewed_at TEXT NOT NULL,
      reviewed_revision INTEGER NOT NULL DEFAULT 1
    );
  `);
  ensureColumn(db, 'monitoring_item', 'content_hash', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'monitoring_item', 'content_revision', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'monitoring_item', 'previous_content_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'monitoring_review', 'reviewed_revision', 'INTEGER NOT NULL DEFAULT 1');
}

function requiredText(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} must be a non-empty string`);
  return value.trim();
}

function textList(values, label) {
  if (!Array.isArray(values)) throw new TypeError(`${label} must be an array`);
  return [...new Set(values.map((value) => requiredText(value, label)))];
}

export function httpUrl(value, base) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value, base);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url;
  } catch {
    // A feed may carry an opaque ID in place of a URL.
  }
  return null;
}

function normalizeSource(source) {
  const url = validatePublicFeedUrl(typeof source === 'string' ? source : source?.url);
  url.hash = '';
  const name = source.name == null ? url.hostname : requiredText(source.name, 'source name');
  return { url: url.href, name };
}

function readSubscription(row) {
  return row ? { id: row.id, revision: row.revision, ...JSON.parse(row.config_json) } : null;
}

function readRun(row) {
  return row ? {
    id: row.id,
    subscriptionId: row.subscription_id,
    revision: row.revision,
    from: row.window_start,
    to: row.window_end,
    startedAt: row.started_at,
    sources: JSON.parse(row.sources_json),
  } : null;
}

export function createMonitoringStore(db) {
  ensureMonitoringSchema(db);

  function getSubscription(id) {
    return readSubscription(db.prepare('SELECT * FROM monitoring_subscription WHERE id = ?').get(id));
  }

  function saveSubscription({
    id = randomUUID(), name, brand = null, aliases = [], competitors = [],
    excludeTerms = [], frequency = 'daily', sources,
  }) {
    if (!Object.hasOwn(PERIODS, frequency)) throw new RangeError('Expected daily or weekly frequency');
    if (!Array.isArray(sources) || !sources.length) throw new TypeError('At least one feed is required');
    const feeds = sources.map(normalizeSource);
    if (new Set(feeds.map((feed) => feed.url)).size !== feeds.length) throw new TypeError('Duplicate feed URL');
    const config = {
      name: requiredText(name ?? brand, 'name'),
      brand: brand === null ? null : requiredText(brand, 'brand'),
      aliases: textList(aliases, 'aliases'),
      competitors: competitors.map((input) => {
        const { name, aliases = [] } = typeof input === 'string' ? { name: input } : input;
        return { name: requiredText(name, 'competitor name'), aliases: textList(aliases, 'competitor aliases') };
      }),
      excludeTerms: textList(excludeTerms, 'excludeTerms'),
      frequency,
      sources: feeds,
    };
    return readSubscription(db.prepare(`
      INSERT INTO monitoring_subscription (id, config_json) VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET
        revision = revision + (config_json <> excluded.config_json),
        config_json = excluded.config_json
      RETURNING *
    `).get(requiredText(id, 'id'), JSON.stringify(config)));
  }

  function listSubscriptions() {
    return db.prepare('SELECT * FROM monitoring_subscription ORDER BY id').all().map(readSubscription);
  }

  function latestRun(subscriptionId, revision) {
    return readRun(db.prepare(`
      SELECT * FROM monitoring_run WHERE subscription_id = ? AND revision = ?
      ORDER BY started_at DESC, id DESC LIMIT 1
    `).get(subscriptionId, revision));
  }

  function listRuns(subscriptionId, revision, { from, to }) {
    return db.prepare(`
      SELECT * FROM monitoring_run WHERE subscription_id = ? AND revision = ?
      AND window_start < ? AND window_end > ? ORDER BY started_at DESC, id DESC
    `).all(subscriptionId, revision, to, from).map(readRun);
  }

  function recordRun({ subscriptionId, revision, from, to, startedAt, sources }, items) {
    return withImmediateTransaction(db, () => {
      const findExisting = db.prepare(`
        SELECT id, published_at, observed_at, item_json, content_hash, content_revision, previous_content_json
        FROM monitoring_item
        WHERE subscription_id = ? AND source_url = ? AND native_id = ?
      `);
      const insertItem = db.prepare(`
        INSERT INTO monitoring_item (
          subscription_id, source_url, native_id, published_at, observed_at,
          item_json, content_hash, content_revision, previous_content_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, '[]')
      `);
      const updateUnchanged = db.prepare(`
        UPDATE monitoring_item
        SET published_at = ?, observed_at = ?, item_json = ?, content_hash = ?
        WHERE id = ?
      `);
      const updateRevised = db.prepare(`
        UPDATE monitoring_item
        SET published_at = ?, observed_at = ?, item_json = ?, content_hash = ?,
            content_revision = ?, previous_content_json = ?
        WHERE id = ?
      `);
      for (const { matched, ...item } of items) {
        const newHash = computeItemContentHash(item);
        const itemJson = JSON.stringify(item);
        const existing = findExisting.get(subscriptionId, item.sourceUrl, item.nativeId);
        if (!existing) {
          if (matched) {
            insertItem.run(
              subscriptionId,
              item.sourceUrl,
              item.nativeId,
              item.publishedAt,
              startedAt,
              itemJson,
              newHash,
            );
          }
          continue;
        }
        if (startedAt < existing.observed_at) continue;
        const oldHash = existing.content_hash || computeItemContentHash(JSON.parse(existing.item_json));
        const currentRevision = existing.content_revision ?? 1;
        if (newHash !== oldHash) {
          const existingItem = JSON.parse(existing.item_json);
          const history = JSON.parse(existing.previous_content_json || '[]');
          history.push({
            revision: currentRevision,
            contentHash: oldHash,
            publishedAt: existing.published_at,
            observedAt: existing.observed_at,
            supersededAt: startedAt,
            title: existingItem.title ?? '',
            text: existingItem.text ?? '',
            url: existingItem.url ?? null,
            item: existingItem,
          });
          const trimmedHistory = history.slice(-MAX_ITEM_REVISIONS);
          updateRevised.run(
            item.publishedAt,
            startedAt,
            itemJson,
            newHash,
            currentRevision + 1,
            JSON.stringify(trimmedHistory),
            existing.id,
          );
        } else {
          updateUnchanged.run(
            item.publishedAt,
            startedAt,
            itemJson,
            newHash,
            existing.id,
          );
        }
      }
      return readRun(db.prepare(`
        INSERT INTO monitoring_run (subscription_id, revision, window_start, window_end, started_at, sources_json)
        VALUES (?, ?, ?, ?, ?, ?) RETURNING *
      `).get(subscriptionId, revision, from, to, startedAt, JSON.stringify(sources)));
    });
  }

  function listItems(
    subscriptionId,
    { before = '9999-12-31T23:59:59.999Z', after = null, includeHistory = true } = {},
  ) {
    const historyCol = includeHistory ? 'item.previous_content_json' : `'[]' AS previous_content_json`;
    const rows = after
      ? db.prepare(`
          SELECT item.id, item.item_json, item.content_hash, item.content_revision, ${historyCol},
                 review.correction_json, review.reviewed_at, review.reviewed_revision
          FROM monitoring_item AS item LEFT JOIN monitoring_review AS review ON review.item_id = item.id
          WHERE item.subscription_id = ? AND item.published_at >= ? AND item.published_at < ?
          ORDER BY item.published_at, item.id
        `).all(subscriptionId, after, before)
      : db.prepare(`
          SELECT item.id, item.item_json, item.content_hash, item.content_revision, ${historyCol},
                 review.correction_json, review.reviewed_at, review.reviewed_revision
          FROM monitoring_item AS item LEFT JOIN monitoring_review AS review ON review.item_id = item.id
          WHERE item.subscription_id = ? AND item.published_at < ?
          ORDER BY item.published_at, item.id
        `).all(subscriptionId, before);
    return rows.map((row) => {
      const parsedItem = JSON.parse(row.item_json);
      const contentRevision = row.content_revision ?? 1;
      const previousContent = includeHistory ? JSON.parse(row.previous_content_json || '[]') : [];
      const reviewedRevision = row.correction_json ? (row.reviewed_revision ?? 1) : null;
      const staleReview = row.correction_json ? reviewedRevision < contentRevision : false;
      const review = row.correction_json
        ? {
            ...JSON.parse(row.correction_json),
            reviewedAt: row.reviewed_at,
            reviewedRevision,
            staleReview,
          }
        : null;
      return {
        id: row.id,
        ...parsedItem,
        contentHash: row.content_hash || computeItemContentHash(parsedItem),
        contentRevision,
        previousContent,
        staleReview,
        review,
      };
    });
  }

  function reviewItem(subscriptionId, itemId, patch, { now = Date.now() } = {}) {
    const correction = {};
    if (Object.hasOwn(patch, 'topics')) {
      correction.topics = patch.topics === null ? null : textList(patch.topics, 'topics');
    }
    if (Object.hasOwn(patch, 'sentiment')) {
      if (patch.sentiment !== null && !SENTIMENTS.has(patch.sentiment)) throw new TypeError('Invalid sentiment');
      correction.sentiment = patch.sentiment;
    }
    if (Object.hasOwn(patch, 'excluded')) {
      if (typeof patch.excluded !== 'boolean') throw new TypeError('excluded must be a boolean');
      correction.excluded = patch.excluded;
    }
    if (!Object.keys(correction).length) throw new TypeError('A correction is required');
    const reviewedAt = new Date(now).toISOString();
    return withImmediateTransaction(db, () => {
      const row = db.prepare(`
        SELECT item.content_revision, review.correction_json, review.reviewed_revision
        FROM monitoring_item AS item
        LEFT JOIN monitoring_review AS review ON review.item_id = item.id
        WHERE item.id = ? AND item.subscription_id = ?
      `).get(itemId, subscriptionId);
      if (!row) throw new Error('Monitoring item not found');
      const currentRevision = row.content_revision ?? 1;
      const priorRevision = row.reviewed_revision ?? 1;
      const base = row.correction_json && priorRevision === currentRevision
        ? JSON.parse(row.correction_json)
        : {};
      const next = { ...base, ...correction };
      db.prepare(`
        INSERT INTO monitoring_review (item_id, correction_json, reviewed_at, reviewed_revision)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(item_id) DO UPDATE SET
          correction_json = excluded.correction_json,
          reviewed_at = excluded.reviewed_at,
          reviewed_revision = excluded.reviewed_revision
      `).run(itemId, JSON.stringify(next), reviewedAt, currentRevision);
      return { ...next, reviewedAt, reviewedRevision: currentRevision, staleReview: false };
    });
  }

  return { saveSubscription, getSubscription, listSubscriptions, latestRun, listRuns, recordRun, listItems, reviewItem };
}
