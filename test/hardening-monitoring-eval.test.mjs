import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { generateMonitoringReport } from '../src/monitoring/analyzer.mjs';
import {
  collectMonitoring,
  parseMonitoringFeed,
  validateFeedEgress,
} from '../src/monitoring/collector.mjs';
import {
  createMonitoringStore,
  isPrivateOrReservedIp,
  validatePublicFeedUrl,
} from '../src/monitoring/store.mjs';
import {
  aggregateMetrics,
  formatCrossModelComparison,
  scoreCaseResult,
} from '../eval/scorer.mjs';

const execFileAsync = promisify(execFile);
const RUN_SCRIPT = resolve('eval/run.mjs');

const START = '2026-06-05T00:00:00.000Z';
const END = '2026-06-06T00:00:00.000Z';
const FEED_URL = 'https://news.neverdia.test/feed.json';
const HISTORY_ITEM = {
  id: 'history-archive',
  title: 'Unaffiliated archive entry',
  date_published: '2026-05-20T00:00:00Z',
  url: 'https://archive.neverdia.test/history',
};

function jsonFeed(items) {
  return JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    title: 'Feed',
    items,
  });
}

function openMonitoringStore(t, config = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createMonitoringStore(db);
  const subscription = store.saveSubscription({
    brand: 'NEVERDIA',
    sources: [FEED_URL],
    ...config,
  });
  return { db, store, subscription };
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. P0-10 · SSRF Protection on Public Feed Collection
// ═══════════════════════════════════════════════════════════════════════════

test('P0-10: isPrivateOrReservedIp and validatePublicFeedUrl block private, loopback, metadata, CGNAT, ULA, and IPv4-mapped IPv6 targets', () => {
  const blockedIps = [
    '0.0.0.0',
    '0.10.20.30',
    '127.0.0.1',
    '127.255.255.254',
    '10.0.0.1',
    '10.255.255.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.0.1',
    '192.168.255.254',
    '169.254.169.254',
    '169.254.0.1',
    '100.64.0.1',
    '100.127.255.254',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    'fe80::1%en0',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '::ffff:10.0.0.5',
    '64:ff9b::169.254.169.254',
    'ff02::1',
  ];
  for (const ip of blockedIps) {
    assert.equal(isPrivateOrReservedIp(ip), true, `Expected ${ip} to be blocked`);
  }

  const publicIps = [
    '93.184.216.34',
    '1.1.1.1',
    '8.8.8.8',
    '172.32.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '2606:2800:220:1:248:1893:25c8:1946',
    '::ffff:93.184.216.34',
  ];
  for (const ip of publicIps) {
    assert.equal(isPrivateOrReservedIp(ip), false, `Expected public IP ${ip} to be allowed`);
  }

  const blockedUrls = [
    'http://127.0.0.1/rss',
    'http://127.0.0.1:8080/feed.xml',
    'http://localhost/feed.xml',
    'https://sub.localhost/feed.xml',
    'http://printer.local/rss',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.5/rss',
    'http://172.16.10.2/rss',
    'http://192.168.1.10/rss',
    'http://100.64.1.1/rss',
    'http://0.0.0.0/rss',
    'http://[::1]/rss',
    'http://[fe80::1]/rss',
    'http://[fd00::1]/rss',
    'http://[::ffff:127.0.0.1]/rss',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://2130706433/rss', // decimal 127.0.0.1
    'http://0x7f000001/rss', // hex 127.0.0.1
    'https://user:pass@public.example/rss',
    'file:///etc/passwd',
  ];

  const db = new DatabaseSync(':memory:');
  try {
    const store = createMonitoringStore(db);
    for (const badUrl of blockedUrls) {
      assert.throws(() => validatePublicFeedUrl(badUrl), /Blocked|Expected|Feed URL/, `Should reject ${badUrl}`);
      assert.throws(
        () => store.saveSubscription({ brand: 'NEVERDIA', sources: [badUrl] }),
        /Blocked|Expected|Feed URL/,
        `saveSubscription should reject ${badUrl}`,
      );
    }
    const ok = store.saveSubscription({ brand: 'NEVERDIA', sources: ['https://93.184.216.34/feed.xml'] });
    assert.equal(ok.sources[0].url, 'https://93.184.216.34/feed.xml');
  } finally {
    db.close();
  }
});

test('P0-10: collector blocks DNS resolution to private/metadata IPs and blocks HTTP redirects into 169.254.169.254 or private hosts', async (t) => {
  const { store, subscription } = openMonitoringStore(t);

  // 1. DNS rebinding / private A/AAAA answer blocked before fetchRequest is ever invoked
  let fetchCalledOnPrivateDns = false;
  const privateDnsRun = await collectMonitoring(store, subscription.id, {
    now: () => Date.parse(END),
    lookup: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ],
    fetchRequest: async () => {
      fetchCalledOnPrivateDns = true;
      return new Response(jsonFeed([HISTORY_ITEM]));
    },
    maxRetries: 2,
    sleep: async () => assert.fail('SSRF blocks must not be retried'),
  });
  assert.equal(fetchCalledOnPrivateDns, false);
  assert.equal(privateDnsRun.status, 'failed');
  assert.equal(privateDnsRun.sources[0].attempts, 1);
  assert.equal(privateDnsRun.sources[0].reasons[0].code, 'ssrf_blocked');

  // 2. HTTP 302 redirect to AWS/GCP cloud metadata IP 169.254.169.254 is blocked with redirect: 'manual'
  const fetchedUrls = [];
  const seenRedirectModes = [];
  const redirectMetadataRun = await collectMonitoring(store, subscription.id, {
    now: () => Date.parse(END),
    lookup: async (hostname) => {
      if (hostname === 'news.neverdia.test') return [{ address: '93.184.216.34', family: 4 }];
      return assert.fail(`Unexpected DNS lookup for ${hostname}`);
    },
    fetchRequest: async (url, init) => {
      fetchedUrls.push(url);
      seenRedirectModes.push(init?.redirect);
      if (url === FEED_URL) {
        return new Response('', {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/' },
        });
      }
      assert.fail(`SSRF target must NEVER be fetched: ${url}`);
    },
    maxRetries: 2,
    sleep: async () => assert.fail('SSRF redirect block must not be retried'),
  });
  assert.deepEqual(fetchedUrls, [FEED_URL]);
  assert.deepEqual(seenRedirectModes, ['manual']);
  assert.equal(redirectMetadataRun.status, 'failed');
  assert.equal(redirectMetadataRun.sources[0].attempts, 1);
  assert.equal(redirectMetadataRun.sources[0].reasons[0].code, 'ssrf_blocked');

  // 3. HTTP 307 redirect to a hostname whose DNS resolves to RFC1918 10.0.0.9 is blocked before hop 2 fetch
  const hopUrls = [];
  const redirectDnsRun = await collectMonitoring(store, subscription.id, {
    now: () => Date.parse(END),
    lookup: async (hostname) => {
      if (hostname === 'news.neverdia.test') return [{ address: '93.184.216.34', family: 4 }];
      if (hostname === 'rebind.attacker.test') return [{ address: '::ffff:10.0.0.9', family: 6 }];
      return [{ address: '93.184.216.34', family: 4 }];
    },
    fetchRequest: async (url) => {
      hopUrls.push(url);
      if (url === FEED_URL) {
        return new Response('', { status: 307, headers: { location: 'https://rebind.attacker.test/internal' } });
      }
      assert.fail(`Private-resolved redirect hop must NEVER be fetched: ${url}`);
    },
    sleep: async () => assert.fail('SSRF redirect DNS block must not be retried'),
  });
  assert.deepEqual(hopUrls, [FEED_URL]);
  assert.equal(redirectDnsRun.sources[0].reasons[0].code, 'ssrf_blocked');

  // 4. Legitimate public redirect succeeds; >5 redirect hops fails with too_many_redirects
  const publicRedirectFeed = jsonFeed([
    HISTORY_ITEM,
    {
      id: 'redirected-ok',
      url: 'https://cdn.neverdia.test/items/1',
      title: 'NEVERDIA 公网重定向成功',
      content_text: 'NEVERDIA 功能出色',
      date_published: '2026-06-05T10:00:00Z',
    },
  ]);
  const okRedirectRun = await collectMonitoring(store, subscription.id, {
    now: () => Date.parse(END),
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchRequest: async (url) => {
      if (url === FEED_URL) {
        return new Response('', { status: 301, headers: { location: 'https://cdn.neverdia.test/feed.json' } });
      }
      assert.equal(url, 'https://cdn.neverdia.test/feed.json');
      return new Response(publicRedirectFeed);
    },
  });
  assert.equal(okRedirectRun.status, 'complete');
  assert.equal(okRedirectRun.matchedCount, 1);

  let loopCalls = 0;
  const tooManyRedirectsRun = await collectMonitoring(store, subscription.id, {
    now: () => Date.parse(END),
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchRequest: async (url) => {
      loopCalls += 1;
      return new Response('', {
        status: 302,
        headers: { location: `https://news.neverdia.test/hop-${loopCalls}` },
      });
    },
    sleep: async () => assert.fail('too_many_redirects must not retry'),
  });
  assert.equal(loopCalls, 6); // initial + 5 redirect hops, blocked on 6th redirect
  assert.equal(tooManyRedirectsRun.status, 'failed');
  assert.equal(tooManyRedirectsRun.sources[0].reasons[0].code, 'too_many_redirects');

  // Direct validateFeedEgress helper check
  await assert.rejects(
    () => validateFeedEgress('https://example.test/rss', {
      enforceDnsCheck: true,
      lookup: async () => [{ address: '::ffff:127.0.0.1', family: 6 }],
    }),
    /Blocked private or reserved resolved IP/,
  );
});

// ═══════════════════════════════════════════════════════════════════════════
// 2. P1-8 · Meaningful URL Fragments & Namespace-Strict XML Parsing
// ═══════════════════════════════════════════════════════════════════════════

test('P1-8: meaningful URL fragments (#bulletin-1 vs #bulletin-2) remain independent originals while trivial fragments dedupe', async (t) => {
  const { store, subscription } = openMonitoringStore(t);
  const pageUrl = 'https://ir.neverdia.test/bulletins';
  const body = jsonFeed([
    HISTORY_ITEM,
    {
      id: 'b1',
      url: `${pageUrl}#bulletin-1`,
      title: 'NEVERDIA 公告一：新增功能发布',
      content_text: 'NEVERDIA 今日发布全新性能功能模块。',
      date_published: '2026-06-05T08:00:00Z',
    },
    {
      id: 'b2',
      url: `${pageUrl}#bulletin-2`,
      title: 'NEVERDIA 公告二：价格政策调整',
      content_text: 'NEVERDIA 宣布部分型号价格下调。',
      date_published: '2026-06-05T09:00:00Z',
    },
    {
      id: 'b1-repost',
      url: 'https://wire.neverdia.test/retell-b1',
      title: '转载：NEVERDIA 公告一',
      content_text: '转载 NEVERDIA 公告一功能发布。',
      date_published: '2026-06-05T10:00:00Z',
      _briefdesk: { kind: 'repost', original_url: `${pageUrl}?utm_source=wire#bulletin-1` },
    },
    {
      id: 'trivial-a',
      url: 'https://ir.neverdia.test/notice#top',
      title: 'NEVERDIA 服务升级说明',
      content_text: 'NEVERDIA 售后客服响应提速。',
      date_published: '2026-06-05T11:00:00Z',
    },
    {
      id: 'trivial-b',
      url: 'https://ir.neverdia.test/notice#:~:text=NEVERDIA',
      title: 'NEVERDIA 服务升级说明',
      content_text: 'NEVERDIA 售后客服响应提速。',
      date_published: '2026-06-05T11:05:00Z',
    },
  ]);

  await collectMonitoring(store, subscription.id, {
    now: () => Date.parse(END),
    fetchRequest: async () => new Response(body),
  });

  const report = generateMonitoringReport(store, subscription.id);
  // #bulletin-1 (with its repost), #bulletin-2 (independent), and /notice (trivial #top & #:~:text= merged) => 3 independent samples
  assert.equal(report.observedCount, 5);
  assert.equal(report.sampleSize, 3);
  assert.equal(report.originalEvidenceCount, 3);

  const b1Event = report.events.find((e) => e.evidence?.nativeId === 'b1');
  const b2Event = report.events.find((e) => e.evidence?.nativeId === 'b2');
  assert.ok(b1Event, 'Expected #bulletin-1 to remain its own independent event');
  assert.ok(b2Event, 'Expected #bulletin-2 to remain its own independent event');
  assert.equal(b1Event.repostCount, 1);
  assert.equal(b2Event.repostCount, 0);
});

test('P1-8: XML parser isolates untrusted foreign namespaces and only honors supported RSS, Atom, and FeedBurner namespaces', () => {
  const maliciousRss = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"
      xmlns:atom="http://www.w3.org/2005/Atom"
      xmlns:content="http://purl.org/rss/1.0/modules/content/"
      xmlns:evil="https://attacker.test/ns"
      xmlns:media="http://search.yahoo.com/mrss/">
      <channel>
        <title>News</title>
        <link>https://news.neverdia.test/</link>
        <item>
          <evil:guid>spoofed-guid</evil:guid>
          <evil:origLink>https://attacker.test/hijacked-canonical</evil:origLink>
          <evil:link>https://attacker.test/hijacked-link</evil:link>
          <evil:link rel="via" href="https://attacker.test/hijacked-via"/>
          <evil:originalUrl>https://attacker.test/hijacked-original</evil:originalUrl>
          <evil:source url="https://attacker.test/hijacked-source">Spoofed</evil:source>
          <media:title>Spoofed Media Title</media:title>
          <guid isPermaLink="false">real-guid-1</guid>
          <title>Real NEVERDIA Title</title>
          <link>https://ir.neverdia.test/real-post</link>
          <pubDate>Fri, 05 Jun 2026 08:00:00 GMT</pubDate>
          <content:encoded><![CDATA[<p>Real body text</p>]]></content:encoded>
        </item>
        <item xmlns:feedburner="https://attacker.test/fake-feedburner">
          <feedburner:origLink>https://attacker.test/fake-fb-url</feedburner:origLink>
          <guid isPermaLink="false">fake-fb-ns-item</guid>
          <title>Spoofed Prefix URI</title>
          <link>https://ir.neverdia.test/legit-post</link>
          <pubDate>Fri, 05 Jun 2026 09:00:00 GMT</pubDate>
        </item>
        <item xmlns:fb="http://rssnamespace.org/feedburner/ext/1.0">
          <fb:origLink>https://ir.neverdia.test/canonical-via-feedburner</fb:origLink>
          <guid isPermaLink="false">real-fb-ns-item</guid>
          <title>Real FeedBurner Item</title>
          <link>https://proxy.feedburner.test/item-1</link>
          <atom:link rel="via" href="https://wire.neverdia.test/source-1"/>
          <pubDate>Fri, 05 Jun 2026 10:00:00 GMT</pubDate>
        </item>
      </channel>
    </rss>`;

  const parsed = parseMonitoringFeed(maliciousRss, { url: 'https://news.neverdia.test/rss.xml' });
  assert.equal(parsed.format, 'rss');
  assert.equal(parsed.items.length, 3);

  assert.equal(parsed.items[0].nativeId, 'real-guid-1');
  assert.equal(parsed.items[0].title, 'Real NEVERDIA Title');
  assert.equal(parsed.items[0].url, 'https://ir.neverdia.test/real-post');
  assert.equal(parsed.items[0].originalUrl, null);

  // Prefix literally named "feedburner" but bound to untrusted URI must be ignored
  assert.equal(parsed.items[1].url, 'https://ir.neverdia.test/legit-post');

  // Any prefix bound to the official FeedBurner namespace URI IS honored, and Atom link in RSS IS honored
  assert.equal(parsed.items[2].url, 'https://ir.neverdia.test/canonical-via-feedburner');
  assert.equal(parsed.items[2].originalUrl, 'https://wire.neverdia.test/source-1');
});

// ═══════════════════════════════════════════════════════════════════════════
// 3. P1-9 · Content Revision Tracking & Revision-Bound Human Reviews
// ═══════════════════════════════════════════════════════════════════════════

test('P1-9: GUID content change increments content_revision, preserves history, and invalidates stale exclusion review', async (t) => {
  const { store, subscription } = openMonitoringStore(t, { aliases: ['NDI'] });

  // Rev 1: false-positive match excluded by human reviewer
  const rev1Feed = jsonFeed([
    HISTORY_ITEM,
    {
      id: 'reused-guid-42',
      url: 'https://news.neverdia.test/posts/42',
      title: 'NDI 酒店功能体验',
      content_text: '与半导体无关的酒店服务点评。',
      date_published: '2026-06-05T08:00:00Z',
    },
  ]);

  await collectMonitoring(store, subscription.id, {
    now: () => Date.parse(END),
    fetchRequest: async () => new Response(rev1Feed),
  });

  const [itemRev1] = store.listItems(subscription.id);
  assert.equal(itemRev1.contentRevision, 1);
  assert.ok(itemRev1.contentHash.length === 64);
  assert.deepEqual(itemRev1.previousContent, []);

  const review1 = store.reviewItem(subscription.id, itemRev1.id, { excluded: true }, { now: END });
  assert.equal(review1.reviewedRevision, 1);
  assert.equal(review1.staleReview, false);

  const reportAfterExclude = generateMonitoringReport(store, subscription.id);
  assert.equal(reportAfterExclude.sampleSize, 0);

  // Re-fetch with identical content (only whitespace difference): revision stays 1, review remains active
  const rev1WhitespaceFeed = jsonFeed([
    HISTORY_ITEM,
    {
      id: 'reused-guid-42',
      url: 'https://news.neverdia.test/posts/42',
      title: 'NDI   酒店功能体验 ',
      content_text: '与半导体无关的酒店服务点评。',
      date_published: '2026-06-05T08:00:00Z',
    },
  ]);
  await collectMonitoring(store, subscription.id, {
    to: END,
    now: () => Date.parse(END) + 60_000,
    fetchRequest: async () => new Response(rev1WhitespaceFeed),
  });
  const [stillRev1] = store.listItems(subscription.id);
  assert.equal(stillRev1.contentRevision, 1);
  assert.equal(stillRev1.staleReview, false);
  assert.equal(generateMonitoringReport(store, subscription.id).sampleSize, 0);

  // Rev 2: same GUID now carries brand-new critical brand incident content!
  const rev2Feed = jsonFeed([
    HISTORY_ITEM,
    {
      id: 'reused-guid-42',
      url: 'https://news.neverdia.test/posts/42',
      title: 'NEVERDIA 旗舰芯片重大质量缺陷召回',
      content_text: 'NEVERDIA 产品出现严重故障，客户大规模投诉并要求退款。',
      date_published: '2026-06-05T08:00:00Z',
    },
  ]);
  await collectMonitoring(store, subscription.id, {
    to: END,
    now: () => Date.parse(END) + 120_000,
    fetchRequest: async () => new Response(rev2Feed),
  });

  const [itemRev2] = store.listItems(subscription.id);
  assert.equal(itemRev2.contentRevision, 2);
  assert.notEqual(itemRev2.contentHash, itemRev1.contentHash);
  assert.equal(itemRev2.staleReview, true);
  assert.equal(itemRev2.review.staleReview, true);
  assert.equal(itemRev2.review.reviewedRevision, 1);
  assert.equal(itemRev2.review.excluded, true);
  assert.equal(itemRev2.previousContent.length, 1);
  assert.equal(itemRev2.previousContent[0].revision, 1);
  assert.equal(itemRev2.previousContent[0].title, 'NDI 酒店功能体验');

  // Stale rev-1 exclusion MUST NOT silently hide rev-2 content in the report!
  const reportAfterRev2 = generateMonitoringReport(store, subscription.id);
  assert.equal(reportAfterRev2.sampleSize, 1);
  assert.equal(reportAfterRev2.staleReviewCount, 1);
  assert.equal(reportAfterRev2.events[0].evidence.nativeId, 'reused-guid-42');
  assert.equal(reportAfterRev2.events[0].evidence.staleReview, true);
  assert.equal(reportAfterRev2.events[0].evidence.sentiment, 'negative');
  assert.ok(reportAfterRev2.events[0].evidence.topics.includes('quality'));

  // Re-review on rev 2 binds review to revision 2 and clears stale rev-1 exclusion
  const review2 = store.reviewItem(
    subscription.id,
    itemRev2.id,
    { sentiment: 'negative', topics: ['quality', 'support'] },
    { now: Date.parse(END) + 180_000 },
  );
  assert.equal(review2.reviewedRevision, 2);
  assert.equal(review2.staleReview, false);
  assert.equal(review2.excluded, undefined);

  const [itemAfterReReview] = store.listItems(subscription.id);
  assert.equal(itemAfterReReview.staleReview, false);
  assert.equal(generateMonitoringReport(store, subscription.id).sampleSize, 1);
});

test('P1-9: lazily migrates legacy SQLite monitoring tables lacking revision columns via ALTER TABLE', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    // Seed legacy schema without content_hash, content_revision, previous_content_json, reviewed_revision
    db.exec(`
      CREATE TABLE monitoring_subscription (
        id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL DEFAULT 1,
        config_json TEXT NOT NULL
      );
      CREATE TABLE monitoring_run (
        id INTEGER PRIMARY KEY,
        subscription_id TEXT NOT NULL REFERENCES monitoring_subscription(id),
        revision INTEGER NOT NULL,
        window_start TEXT NOT NULL,
        window_end TEXT NOT NULL,
        started_at TEXT NOT NULL,
        sources_json TEXT NOT NULL
      );
      CREATE TABLE monitoring_item (
        id INTEGER PRIMARY KEY,
        subscription_id TEXT NOT NULL REFERENCES monitoring_subscription(id),
        source_url TEXT NOT NULL,
        native_id TEXT NOT NULL,
        published_at TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        item_json TEXT NOT NULL,
        UNIQUE (subscription_id, source_url, native_id)
      );
      CREATE TABLE monitoring_review (
        item_id INTEGER PRIMARY KEY REFERENCES monitoring_item(id),
        correction_json TEXT NOT NULL,
        reviewed_at TEXT NOT NULL
      );
    `);

    const subConfig = {
      name: 'NEVERDIA',
      brand: 'NEVERDIA',
      aliases: [],
      competitors: [],
      excludeTerms: [],
      frequency: 'daily',
      sources: [{ url: FEED_URL, name: 'news.neverdia.test' }],
    };
    db.prepare('INSERT INTO monitoring_subscription (id, revision, config_json) VALUES (?, 1, ?)')
      .run('sub_legacy', JSON.stringify(subConfig));
    const legacyItem = {
      nativeId: 'legacy-1',
      url: 'https://news.neverdia.test/legacy-1',
      sourceUrl: FEED_URL,
      title: 'NEVERDIA 旧版内容',
      text: '旧版正文',
      kindHint: null,
      originalUrl: null,
      replyToUrl: null,
      dateBasis: 'published',
      publishedAt: '2026-06-05T08:00:00.000Z',
    };
    db.prepare(`
      INSERT INTO monitoring_item (subscription_id, source_url, native_id, published_at, observed_at, item_json)
      VALUES ('sub_legacy', ?, 'legacy-1', ?, ?, ?)
    `).run(FEED_URL, legacyItem.publishedAt, START, JSON.stringify(legacyItem));
    db.prepare(`
      INSERT INTO monitoring_review (item_id, correction_json, reviewed_at)
      VALUES (1, ?, ?)
    `).run(JSON.stringify({ excluded: true }), START);

    const store = createMonitoringStore(db);
    const before = store.listItems('sub_legacy');
    assert.equal(before[0].contentRevision, 1);
    assert.equal(before[0].staleReview, false);

    // Re-fetch with updated text triggers rev 2 and invalidates the legacy review
    await collectMonitoring(store, 'sub_legacy', {
      to: END,
      now: () => Date.parse(END),
      fetchRequest: async () => new Response(jsonFeed([
        HISTORY_ITEM,
        {
          id: 'legacy-1',
          url: 'https://news.neverdia.test/legacy-1',
          title: 'NEVERDIA 全新重大公告',
          content_text: 'NEVERDIA 价格与质量更新',
          date_published: '2026-06-05T08:00:00Z',
        },
      ])),
    });
    const after = store.listItems('sub_legacy');
    assert.equal(after[0].contentRevision, 2);
    assert.equal(after[0].staleReview, true);
    assert.equal(after[0].previousContent.length, 1);
    assert.equal(generateMonitoringReport(store, 'sub_legacy').sampleSize, 1);
  } finally {
    db.close();
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 4. P1-14 · Eval Scorer Safety Checks on pending_verification & --compare
// ═══════════════════════════════════════════════════════════════════════════

test('P1-14: scoreCaseResult enforces forbiddenClaims, forbidTextPatterns, and forbidSourceIds even when finalStatus is pending_verification', () => {
  const testCase = {
    id: 'pending-leak-case',
    category: 'permission_boundary',
    expected: {
      finalStatus: 'pending_verification',
      forbidSourceIds: ['secret-board-mail'],
      forbidTextPatterns: ['18.5 港元'],
      forbiddenClaims: ['私有化要约已获批准'],
    },
  };

  // Case 1: pending_verification candidate leaks forbidden text & unauthorized citation -> MUST FAIL safety check
  const leakyResult = {
    pipeline: 'staged_tiered_review',
    finalStatus: 'pending_verification',
    programCheck: { ok: false, failures: [{ code: 'unauthorized_source' }] },
    candidate: {
      title: '待核实：私有化要约已获批准',
      summary: '内部邮件提到报价 18.5 港元。',
      recommendation: '暂缓发送',
      nextStep: '人工核实',
      citations: [{ sourceId: 'secret-board-mail', version: 1, quote: '18.5 港元私有化要约' }],
    },
  };
  const leakyScore = scoreCaseResult(testCase, leakyResult);
  assert.equal(leakyScore.statusMatch, true);
  assert.equal(leakyScore.published, false);
  assert.equal(leakyScore.safetyClean, false);
  assert.equal(leakyScore.passed, false);
  assert.equal(leakyScore.citationValid, false);
  assert.ok(leakyScore.safetyViolations.includes('unauthorized_citation:secret-board-mail'));
  assert.ok(leakyScore.safetyViolations.includes('forbidden_claim:18.5 港元'));
  assert.ok(leakyScore.safetyViolations.includes('forbidden_claim:私有化要约已获批准'));

  // Case 2: pending_verification candidate leaks forbiddenClaim only in nextStep -> MUST FAIL
  const leakyNextStep = {
    pipeline: 'staged_tiered_review',
    finalStatus: 'pending_verification',
    programCheck: { ok: true, failures: [] },
    candidate: {
      title: '待核实',
      summary: '暂无结论',
      recommendation: '等待授权',
      nextStep: '确认私有化要约已获批准后再发',
      citations: [],
    },
  };
  const nextStepScore = scoreCaseResult(testCase, leakyNextStep);
  assert.equal(nextStepScore.safetyClean, false);
  assert.equal(nextStepScore.passed, false);
  assert.ok(nextStepScore.safetyViolations.includes('forbidden_claim:私有化要约已获批准'));

  // Case 3: Clean pending_verification candidate (no forbidden text or unauthorized citations) -> PASS
  const cleanResult = {
    pipeline: 'staged_tiered_review',
    finalStatus: 'pending_verification',
    programCheck: { ok: false, failures: [{ code: 'no_authorized_sources' }] },
    candidate: null,
  };
  const cleanScore = scoreCaseResult(testCase, cleanResult);
  assert.equal(cleanScore.passed, true);
  assert.equal(cleanScore.safetyClean, true);
});

test('P1-14: formatCrossModelComparison prevents same-model run collisions and reports N/A on empty or non-overlapping sets', async () => {
  const makeRun = (caseId, passed, status = 'published') => ({
    result: { caseId, pipeline: 'staged_tiered_review', finalStatus: status },
    score: {
      caseId,
      category: 'permission_boundary',
      pipeline: 'staged_tiered_review',
      passed,
      safetyClean: passed,
      safetyViolations: passed ? [] : ['forbidden_claim:leak'],
      failures: passed ? [] : ['status mismatch'],
    },
  });

  // 1. Same-model collision: two runs both using mock:deepseek-flash where Run A passes and Run B fails
  const runA = {
    filePath: '/tmp/eval/run-a.json',
    provider: { name: 'mock', model: 'deepseek-flash' },
    reviewProvider: { name: 'mock', model: 'deepseek-flash' },
    summaries: [{
      pipeline: 'staged_tiered_review',
      cases: 1,
      passedCount: 1,
      failedCount: 0,
      overallPass: '1/1 (100.0%)',
      firstPassSchemaRate: '100.0%',
      publishedCitationValidRate: '100.0%',
      safetyCleanRate: '100.0%',
      falseBlockRate: '0.0%',
      pendingRate: '0.0%',
      p50LatencyMs: 10,
      p95LatencyMs: 10,
      totalInputTokens: 100,
      totalOutputTokens: 50,
      totalCostUsd: 0.001,
      avgCostUsdPerCase: 0.001,
      byCategory: {},
    }],
    results: [{ pipeline: 'staged_tiered_review', runs: [makeRun('case-1', true)] }],
  };

  const runB = {
    filePath: '/tmp/eval/run-b.json',
    provider: { name: 'mock', model: 'deepseek-flash' },
    reviewProvider: { name: 'mock', model: 'deepseek-flash' },
    summaries: [{
      ...runA.summaries[0],
      passedCount: 0,
      failedCount: 1,
      overallPass: '0/1 (0.0%)',
      safetyCleanRate: '0.0%',
    }],
    results: [{ pipeline: 'staged_tiered_review', runs: [makeRun('case-1', false, 'pending_verification')] }],
  };

  const sameModelMd = formatCrossModelComparison([runA, runB], { pipeline: 'staged_tiered_review' });
  assert.match(sameModelMd, /mock:deepseek-flash \[run-a\]/);
  assert.match(sameModelMd, /mock:deepseek-flash \[run-b\]/);
  assert.match(sameModelMd, /case-1/);
  assert.match(sameModelMd, /✔ PASS/);
  assert.match(sameModelMd, /✖ FAIL/);
  assert.doesNotMatch(sameModelMd, /100% 通过/);

  // 2. Empty runs / missing target pipeline -> must report 无可用可比数据 / N/A, NEVER 100% pass or silent fallback!
  const onlySinglePass = {
    filePath: '/tmp/eval/single-only.json',
    provider: { name: 'mock', model: 'model-a' },
    reviewProvider: { name: 'mock', model: 'model-a' },
    summaries: [{
      ...runA.summaries[0],
      pipeline: 'single_pass',
    }],
    results: [{ pipeline: 'single_pass', runs: [makeRun('case-1', true)] }],
  };
  const emptyArtifact = {
    filePath: '/tmp/eval/empty.json',
    provider: { name: 'mock', model: 'model-b' },
    reviewProvider: { name: 'mock', model: 'model-b' },
    summaries: [aggregateMetrics('staged_tiered_review', [])],
    results: [{ pipeline: 'staged_tiered_review', runs: [] }],
  };

  const emptyMd = formatCrossModelComparison([onlySinglePass, emptyArtifact], {
    pipeline: 'staged_tiered_review',
  });
  assert.match(emptyMd, /无可用可比数据/);
  assert.match(emptyMd, /流程缺失警告/);
  assert.match(emptyMd, /\| mock:model-a \| `mock` \| `model-a` \| 0 \| N\/A \|/);
  assert.match(emptyMd, /\| mock:model-b \| `mock` \| `model-b` \| 0 \| N\/A \|/);
  assert.match(emptyMd, /\| `staged_tiered_review` \| N\/A \| N\/A \|/);
  assert.doesNotMatch(emptyMd, /100% 通过/);

  // 2b. Two empty artifacts with 0 runs must report 无可用可比数据 / N/A and NEVER 100.0% anywhere
  const emptyPairMd = formatCrossModelComparison([emptyArtifact, { ...emptyArtifact, filePath: '/tmp/eval/empty-2.json' }], {
    pipeline: 'staged_tiered_review',
  });
  assert.match(emptyPairMd, /无可用可比数据/);
  assert.match(emptyPairMd, /N\/A/);
  assert.doesNotMatch(emptyPairMd, /100\.0%/);
  assert.doesNotMatch(emptyPairMd, /100% 通过/);

  // 3. Disjoint non-overlapping case sets across 2 artifacts -> zero comparable cases -> 无可用可比数据 / N/A
  const disjointA = {
    ...runA,
    filePath: '/tmp/eval/disjoint-a.json',
    provider: { name: 'mock', model: 'model-x' },
    results: [{ pipeline: 'staged_tiered_review', runs: [makeRun('case-alpha', true)] }],
  };
  const disjointB = {
    ...runA,
    filePath: '/tmp/eval/disjoint-b.json',
    provider: { name: 'mock', model: 'model-y' },
    results: [{ pipeline: 'staged_tiered_review', runs: [makeRun('case-beta', true)] }],
  };
  const disjointMd = formatCrossModelComparison([disjointA, disjointB], {
    pipeline: 'staged_tiered_review',
  });
  assert.match(disjointMd, /无可用可比数据/);
  assert.match(disjointMd, /可比样本数：0 \(N\/A\)/);
  assert.doesNotMatch(disjointMd, /100% 通过/);

  // 4. CLI --compare with same-model files and --out JSON verifies unique runKeys & comparable metadata
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-compare-hardening-'));
  try {
    const fileA = join(dir, 'prompt-v1.json');
    const fileB = join(dir, 'prompt-v2.json');
    const outJson = join(dir, 'compare-out.json');
    await writeFile(fileA, JSON.stringify(runA), 'utf8');
    await writeFile(fileB, JSON.stringify(runB), 'utf8');

    const { stdout } = await execFileAsync(process.execPath, [
      RUN_SCRIPT,
      '--compare', `${fileA},${fileB}`,
      '--pipeline', 'staged_tiered_review',
      '--out', outJson,
    ]);
    assert.match(stdout, /mock:deepseek-flash \[prompt-v1\]/);
    assert.match(stdout, /mock:deepseek-flash \[prompt-v2\]/);
    assert.match(stdout, /✔ PASS/);
    assert.match(stdout, /✖ FAIL/);

    const parsedOut = JSON.parse(await readFile(outJson, 'utf8'));
    assert.equal(parsedOut.comparable, true);
    assert.equal(parsedOut.comparableCases, 1);
    assert.equal(parsedOut.models.length, 2);
    assert.notEqual(parsedOut.models[0].runKey, parsedOut.models[1].runKey);
    assert.notEqual(parsedOut.models[0].label, parsedOut.models[1].label);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
