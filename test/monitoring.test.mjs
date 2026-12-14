import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { generateMonitoringReport } from '../src/monitoring/analyzer.mjs';
import { collectMonitoring, parseMonitoringFeed } from '../src/monitoring/collector.mjs';
import { createMonitoringStore, ensureMonitoringSchema } from '../src/monitoring/store.mjs';

const START = '2026-06-05T00:00:00.000Z';
const END = '2026-06-06T00:00:00.000Z';
const ANNOUNCEMENT = 'https://ir.neverdia.test/2026/h1-outlook';
const RSS = 'https://ir.neverdia.test/rss';
const ATOM = 'https://wire.test/atom';
const JSON_URL = 'https://news.test/feed.json';
const HISTORY = {
  id: 'history',
  title: 'Unaffiliated archive entry',
  date_published: '2026-05-20T00:00:00Z',
  url: 'https://archive.test/history',
};

function openStore(t, config) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createMonitoringStore(db);
  const subscription = store.saveSubscription({ brand: 'NEVERDIA', sources: [JSON_URL], ...config });
  return { db, store, subscription };
}

function rss(...items) {
  return `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"
      xmlns:content="http://purl.org/rss/1.0/modules/content/">
      <channel><title>News</title><link>https://wire.test/</link><description>Updates</description>
        ${items.join('')}
      </channel>
    </rss>`;
}

function rssItem({ id, title, text = '', url, date = 'Fri, 05 Jun 2026 08:00:00 GMT' }) {
  return `<item><guid isPermaLink="false">${id}</guid><title><![CDATA[${title}]]></title>
    <link>${url}</link><pubDate>${date}</pubDate>
    <content:encoded><![CDATA[${text}]]></content:encoded></item>`;
}

function atom(...entries) {
  return `<?xml version="1.0"?>
    <atom:feed xmlns:atom="http://www.w3.org/2005/Atom" xmlns:thr="http://purl.org/syndication/thread/1.0"
      xml:base="https://wire.test/"><atom:title>Wire</atom:title>${entries.join('')}</atom:feed>`;
}

function jsonFeed(items, extra = {}) {
  return JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: 'News', items, ...extra });
}

function jsonItem(id, title, { date = '2026-06-05T10:00:00Z', ...fields } = {}) {
  return { id, url: 'https://news.test/' + id, title, date_published: date, ...fields };
}

function collect(store, subscription, documents, options = {}) {
  return collectMonitoring(store, subscription.id, {
    now: () => Date.parse(END),
    fetchRequest: async (url) => {
      assert.ok(documents.has(url), url);
      return new Response(documents.get(url));
    },
    ...options,
  });
}

test('lazily initializes monitoring tables on the supplied SQLite handle', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)');
    const names = () => db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
      .all().map(({ name }) => name);
    assert.deepEqual(names(), ['unrelated']);
    ensureMonitoringSchema(db);
    ensureMonitoringSchema(db);
    assert.deepEqual(names(), [
      'monitoring_item', 'monitoring_review', 'monitoring_run', 'monitoring_subscription', 'unrelated',
    ]);
  } finally {
    db.close();
  }
});

test('parses RSS 2.0, namespaced Atom and JSON Feed with original links and dates', () => {
  const rssFeed = parseMonitoringFeed(rss(rssItem({
    id: 'original', title: 'NEVERDIA &amp; 显示', text: '<p>营收 8%&ndash;12%</p>',
    url: '/2026/h1-outlook',
  })), { url: RSS });
  assert.equal(rssFeed.format, 'rss');
  assert.deepEqual(rssFeed.items[0], {
    nativeId: 'original', url: ANNOUNCEMENT, title: 'NEVERDIA & 显示', text: '营收 8%–12%',
    kindHint: null, originalUrl: null, replyToUrl: null,
    dateBasis: 'published', publishedAt: '2026-06-05T08:00:00.000Z',
  });

  const atomFeed = parseMonitoringFeed(atom(`
    <atom:entry xml:base="/posts/">
      <atom:id>urn:wire:1</atom:id><atom:title>回复：NEVERDIA &amp; 反馈</atom:title>
      <atom:link rel="self" href="entry.atom"/><atom:link href="1?mode=a&amp;tab=b"/>
      <thr:in-reply-to href="parent"/>
      <atom:published>2026-06-05T17:00:00+08:00</atom:published>
      <atom:updated>2026-06-06T00:00:00Z</atom:updated>
      <atom:content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>功能好&#x7528;</p></div></atom:content>
    </atom:entry>`), { url: ATOM });
  assert.equal(atomFeed.format, 'atom');
  assert.deepEqual(atomFeed.items[0], {
    nativeId: 'urn:wire:1', url: 'https://wire.test/posts/1?mode=a&tab=b', title: '回复：NEVERDIA & 反馈',
    text: '功能好用', kindHint: 'reply', originalUrl: null, replyToUrl: 'https://wire.test/posts/parent',
    dateBasis: 'published', publishedAt: '2026-06-05T09:00:00.000Z',
  });

  const json = parseMonitoringFeed(jsonFeed([{
    id: 'reprint', url: '/post/reprint', external_url: ANNOUNCEMENT, content_html: '<p>NEVERDIA 再发公告</p>',
    date_modified: '2026-06-05T12:00:00Z', _briefdesk: { kind: 'repost' },
  }]), { url: JSON_URL });
  assert.equal(json.format, 'json');
  assert.equal(json.items[0].originalUrl, ANNOUNCEMENT);
  assert.equal(json.items[0].url, 'https://news.test/post/reprint');
  assert.equal(json.items[0].dateBasis, 'updated');
  assert.equal(json.items[0].text, 'NEVERDIA 再发公告');
  assert.throws(() => parseMonitoringFeed('<rss><channel><item></channel></rss>'), /XML/);
  assert.throws(() => parseMonitoringFeed('<html><body>Sign in</body></html>'), /Feed/);
});

test('filters exclusions before aliases and classifies feedback objects within the requested time window', async (t) => {
  const { store, subscription } = openStore(t, {
    aliases: ['ND.I', '毋维'], excludeTerms: ['招聘', 'Sponsored'],
    competitors: [{ name: 'NorthArc', aliases: ['北弧'] }],
  });
  const body = jsonFeed([
    HISTORY,
    jsonItem('own', '试用ND.I的功能好用，质量出色', { date: START }),
    jsonItem('competitor', '北弧退款很慢，我不太满意'),
    jsonItem('ambiguous', 'NEVERDIA 和 NorthArc 有价格差异'),
    jsonItem('hiring', '毋维发布招聘信息'),
    jsonItem('sponsor', 'NEVERDIA 太贵', { content_text: 'sponsored placement' }),
    jsonItem('false-alias', 'NDXI 和 NEVERDIAN 价格很低'),
    jsonItem('before', 'NEVERDIA 退款很慢', { date: '2026-06-04T23:59:59Z' }),
    jsonItem('after', 'NEVERDIA 价格太贵', { date: END }),
  ]);
  const result = await collect(store, subscription, new Map([[JSON_URL, body]]));
  assert.equal(result.matchedCount, 3);
  assert.equal(result.status, 'complete');
  assert.deepEqual(store.listItems(subscription.id).map(({ nativeId }) => nativeId), ['own', 'competitor', 'ambiguous']);
  const report = generateMonitoringReport(store, subscription.id);
  assert.equal(report.sampleSize, 3);
  const events = new Map(report.events.map(({ evidence }) => [evidence.nativeId, evidence]));
  assert.deepEqual(events.get('own').subject, { type: 'own', name: 'NEVERDIA' });
  assert.deepEqual(events.get('own').topics, ['quality', 'features']);
  assert.deepEqual(events.get('competitor').subject, { type: 'competitor', name: 'NorthArc' });
  assert.deepEqual(events.get('competitor').topics, ['support']);
  assert.equal(events.get('competitor').sentiment, 'negative');
  assert.equal(events.get('ambiguous').subject.type, 'unknown');
  assert.deepEqual(report.feedback.find(({ topic }) => topic === 'price').subjects, { own: 0, competitor: 0, unknown: 1 });
});

test('NEVERDIA announcement and three media retellings contribute one original across RSS, Atom and JSON Feed', async (t) => {
  const { store, subscription } = openStore(t, { sources: [RSS, ATOM, JSON_URL] });
  const cninfoUrl = 'https://cninfo.test/news/h1';
  const historyRss = rssItem({
    id: 'history', title: HISTORY.title, url: HISTORY.url, date: 'Wed, 20 May 2026 00:00:00 GMT',
  });
  const official = rssItem({
    id: 'official', title: 'NEVERDIA 发布上半年业绩预告', url: ANNOUNCEMENT,
    text: '公司预计上半年营业收入同比增长 8%–12%。',
  });
  const cninfo = rssItem({
    id: 'cninfo', title: 'NEVERDIA 预告营收增长', url: cninfoUrl, date: 'Fri, 05 Jun 2026 09:00:00 GMT',
    text: `巨潮资讯报道援引 NEVERDIA <a href="${ANNOUNCEMENT}?utm_source=cninfo#statement">官网公告</a>，
      预告上半年营收同比增长 8%–12%。`,
  });
  const reuters = `
    <atom:entry><atom:id>reuters</atom:id><atom:title>NEVERDIA raises growth guidance</atom:title>
      <atom:link href="/reuters/h1"/><atom:link rel="via" href="${cninfoUrl}?fbclid=example"/>
      <atom:published>2026-06-05T10:00:00Z</atom:published>
      <atom:summary>Reuters reports the same guidance from NEVERDIA’s website filing.</atom:summary></atom:entry>
    <atom:entry><atom:id>archive</atom:id><atom:title>Archive</atom:title>
      <atom:published>2026-05-20T00:00:00Z</atom:published></atom:entry>`;
  const bloomberg = jsonItem('bloomberg', 'NEVERDIA guidance covered by Bloomberg', {
    content_text: 'Bloomberg reports the same 8% to 12% first-half revenue growth guidance, citing NEVERDIA’s official website announcement.',
  });
  const documents = new Map([
    [RSS, rss(historyRss, official, cninfo)],
    [ATOM, atom(reuters)],
    [JSON_URL, jsonFeed([HISTORY, bloomberg])],
  ]);
  const run = await collect(store, subscription, documents);
  assert.equal(run.matchedCount, 4);
  await collect(store, subscription, documents);
  const report = generateMonitoringReport(store, subscription.id);
  assert.equal(report.coverage.status, 'complete');
  assert.equal(report.observedCount, 4);
  assert.equal(report.originalEvidenceCount, 1);
  assert.equal(report.sampleSize, 1);
  assert.equal(report.events.length, 1);
  const [event] = report.events;
  assert.equal(event.evidenceStatus, 'collected');
  assert.equal(event.evidence.url, ANNOUNCEMENT);
  assert.equal(event.repostCount, 3);
  assert.deepEqual(event.sources.map(({ kind }) => kind), ['original', 'repost', 'repost', 'repost']);
  assert.equal(event.sources.find(({ nativeId }) => nativeId === 'bloomberg').inferredOrigin, true);
  assert.match(report.markdown, /匹配 4 条，去重后新增独立样本 1 条，其中原创证据 1 份/);
  assert.match(report.markdown, /营业收入同比增长 8%–12%/);
});

test('does not count a later reprint again and preserves independent comments and replies', async (t) => {
  const { store, subscription } = openStore(t);
  const nextDay = '2026-06-07T00:00:00Z';
  const documents = new Map([[JSON_URL, jsonFeed([
    HISTORY,
    jsonItem('official', 'NEVERDIA 上半年业绩预告', { url: ANNOUNCEMENT }),
    jsonItem('repost', 'NEVERDIA 业绩预告转述', {
      date: '2026-06-06T02:00:00Z', external_url: ANNOUNCEMENT, _briefdesk: { kind: 'repost' },
    }),
    jsonItem('comment', '评论：NEVERDIA 质量很差', {
      url: ANNOUNCEMENT + '#comment-1', date: '2026-06-06T03:00:00Z',
      _briefdesk: { kind: 'comment', reply_to_url: ANNOUNCEMENT },
    }),
    jsonItem('reply', '回复：NEVERDIA 客服退款', {
      url: ANNOUNCEMENT + '#comment-2', date: '2026-06-06T04:00:00Z',
      _briefdesk: { kind: 'reply', reply_to_url: ANNOUNCEMENT + '#comment-1' },
    }),
  ])]]);
  await collect(store, subscription, documents);
  await collect(store, subscription, documents, { now: () => Date.parse(nextDay) });
  const report = generateMonitoringReport(store, subscription.id, { to: nextDay, minSamples: 1 });
  assert.equal(report.observedCount, 3);
  assert.equal(report.sampleSize, 2);
  assert.equal(report.originalEvidenceCount, 0);
  assert.equal(report.trend.previousCount, 1);
  assert.deepEqual(report.events.map(({ evidence }) => evidence.kind), ['reply', 'comment', 'original']);
  assert.equal(report.events.find(({ evidence }) => evidence.kind === 'original').newSample, false);
});

test('groups unlinked retellings with matching facts without claiming an uncollected original', async (t) => {
  const { store, subscription } = openStore(t);
  await collect(store, subscription, new Map([[JSON_URL, jsonFeed([
    HISTORY,
    jsonItem('one', '转述：NEVERDIA 上半年业绩预告', { content_text: '营收同比增长 8%–12%' }),
    jsonItem('two', 'NEVERDIA H1 outlook from the official filing', {
      content_text: 'Citing the official filing, first-half revenue growth guidance of 8% to 12%.',
    }),
    jsonItem('different', '转述：NEVERDIA 上半年业绩预告更新', { content_text: '营收同比增长 12%–15%' }),
  ])]]));
  const report = generateMonitoringReport(store, subscription.id);
  assert.equal(report.observedCount, 3);
  assert.equal(report.events.length, 2);
  assert.equal(report.sampleSize, 0);
  assert.equal(report.originalEvidenceCount, 0);
  assert.equal(report.pendingEvidenceCount, 2);
  assert.ok(report.events.every((event) => event.evidenceStatus === 'unverified'));
});

test('retains successful source samples after rate limiting and declares coverage gaps without a trend', async (t) => {
  const { store, subscription } = openStore(t, { sources: [JSON_URL, ATOM] });
  const documents = jsonFeed([
    HISTORY,
    jsonItem('previous', 'NEVERDIA 功能好用', { date: '2026-06-04T15:00:00Z' }),
    jsonItem('current', 'NEVERDIA 价格太贵'),
  ]);
  await collect(store, subscription, new Map([
    [JSON_URL, documents],
    [ATOM, atom(`<atom:entry><atom:id>archive</atom:id><atom:title>Archive</atom:title>
      <atom:published>2026-05-20T00:00:00Z</atom:published></atom:entry>`)],
  ]), { to: START });
  const sleeps = [];
  const requests = [];
  const result = await collect(store, subscription, new Map(), {
    fetchRequest: async (url) => {
      requests.push(url);
      return url === ATOM
        ? new Response('', { status: 429, headers: { 'Retry-After': '2' } })
        : new Response(documents);
    },
    sleep: async (ms) => { sleeps.push(ms); },
    maxRetries: 1,
  });
  assert.deepEqual(requests, [JSON_URL, ATOM, ATOM]);
  assert.deepEqual(sleeps, [2000]);
  assert.equal(result.sources[1].attempts, 2);
  assert.equal(result.sources[1].reasons[0].retryAt, '2026-06-06T00:00:02.000Z');
  const report = generateMonitoringReport(store, subscription.id, { minSamples: 1 });
  assert.equal(report.sampleSize, 1);
  assert.equal(report.coverage.status, 'partial');
  assert.equal(report.coverage.sources[1].status, 'failed');
  assert.deepEqual(report.coverage.sources[1].gaps, [{ from: START, to: END }]);
  assert.equal(report.trend.previousCount, 1);
  assert.equal(report.trend.previousCoverage.status, 'complete');
  assert.equal(report.trend.comparable, false);
  assert.equal(Object.hasOwn(report.trend, 'delta'), false);
  assert.match(report.markdown, /部分覆盖/);
  assert.match(report.markdown, /HTTP 429/);
  assert.match(report.markdown, /趋势暂不可比/);
});

test('marks unresolved retention, pagination and publication time as partial even after HTTP success', async (t) => {
  const { store, subscription } = openStore(t);
  const body = jsonFeed([
    jsonItem('undated', 'NEVERDIA 价格偏高', { date_published: undefined }),
    jsonItem('updated', 'NEVERDIA 功能反馈', { date_published: undefined, date_modified: '2026-06-05T12:00:00Z' }),
    jsonItem('late', 'NEVERDIA 售后反馈'),
  ], { next_url: 'https://news.test/older.json' });
  const result = await collect(store, subscription, new Map([[JSON_URL, body]]));
  assert.equal(result.status, 'partial');
  assert.equal(result.sources[0].undatedCount, 1);
  assert.equal(result.sources[0].updatedOnlyCount, 1);
  assert.deepEqual(result.sources[0].reasons.map(({ code }) => code), [
    'more_pages', 'publication_time_unknown', 'history_unconfirmed',
  ]);
  const report = generateMonitoringReport(store, subscription.id, { minSamples: 1 });
  assert.equal(report.sampleSize, 2);
  assert.match(report.markdown, /更新时间/);
  assert.equal(report.trend.comparable, false);
});

test('honors Retry-After dates and returns complete coverage after a successful retry', async (t) => {
  const { store, subscription } = openStore(t);
  let attempts = 0;
  const waits = [];
  const run = await collect(store, subscription, new Map(), {
    fetchRequest: async () => {
      attempts += 1;
      return attempts === 1
        ? new Response('', { status: 503, headers: { 'Retry-After': 'Sat, 06 Jun 2026 00:00:03 GMT' } })
        : new Response(jsonFeed([HISTORY, jsonItem('feedback', 'NEVERDIA 售后反馈')]));
    },
    sleep: async (ms) => { waits.push(ms); },
  });
  assert.deepEqual(waits, [3000]);
  assert.equal(run.sources[0].attempts, 2);
  assert.equal(run.status, 'complete');
  assert.equal(run.matchedCount, 1);

  const limited = await collect(store, subscription, new Map(), {
    fetchRequest: async () => new Response('', { status: 429, headers: { 'Retry-After': '60' } }),
    sleep: () => assert.fail('Retry-After exceeds the retry budget'),
  });
  assert.equal(limited.sources[0].attempts, 1);
  assert.equal(limited.sources[0].reasons[0].retryAt, '2026-06-06T00:01:00.000Z');
  const latest = generateMonitoringReport(store, subscription.id);
  assert.equal(latest.sampleSize, 1);
  assert.equal(latest.coverage.status, 'failed');
});

test('compares only complete windows with adequate samples and unchanged subscription scope', async (t) => {
  const { store, subscription } = openStore(t, { name: '公开议题', brand: null, aliases: ['开放议题'] });
  const documents = new Map([[JSON_URL, jsonFeed([
    HISTORY,
    jsonItem('yesterday', '开放议题与质量', { date: '2026-06-04T13:00:00Z' }),
    jsonItem('today1', '开放议题与售后'),
    jsonItem('today2', '公开议题与价格'),
  ])]]);
  await collect(store, subscription, documents, { to: START });
  await collect(store, subscription, documents);
  const compared = generateMonitoringReport(store, subscription.id, { minSamples: 1 });
  assert.equal(compared.trend.comparable, true);
  assert.equal(compared.trend.delta, 1);
  assert.deepEqual(compared.events[0].evidence.subject, { type: 'unknown', name: null });
  const small = generateMonitoringReport(store, subscription.id);
  assert.equal(small.trend.comparable, false);
  assert.match(small.markdown, /每期至少需要 5 条独立样本/);
  const revised = store.saveSubscription({ ...subscription, excludeTerms: ['价格'] });
  assert.equal(revised.revision, 2);
  const after = generateMonitoringReport(store, subscription.id, { to: END, minSamples: 1 });
  assert.equal(after.sampleSize, 1);
  assert.equal(after.coverage.status, 'missing');
  assert.equal(after.trend.comparable, false);
});

test('uses weekly subscription cadence and can assemble a weekly report from daily coverage', async (t) => {
  const { store, subscription } = openStore(t, { frequency: 'weekly' });
  const firstEnd = '2026-05-30T00:00:00.000Z';
  const body = jsonFeed([
    HISTORY,
    jsonItem('previous', 'NEVERDIA 本周功能反馈', { date: '2026-05-27T12:00:00Z' }),
    jsonItem('current', 'NEVERDIA 新品质量反馈', { date: '2026-06-03T12:00:00Z' }),
  ]);
  const documents = new Map([[JSON_URL, body]]);
  const first = await collect(store, subscription, documents, { now: () => Date.parse(firstEnd), onlyIfDue: true });
  assert.equal(first.from, '2026-05-23T00:00:00.000Z');
  assert.equal(first.nextDueAt, END);
  const early = await collect(store, subscription, new Map(), { now: () => Date.parse(START), onlyIfDue: true });
  assert.deepEqual(early, { skipped: true, nextDueAt: END });
  for (let day = 1; day <= 7; day += 1) {
    const to = new Date(Date.parse(firstEnd) + day * 86_400_000).toISOString();
    await collect(store, subscription, documents, { period: 'daily', to });
  }
  const report = generateMonitoringReport(store, subscription.id, { minSamples: 1 });
  assert.deepEqual(report.window, { from: firstEnd, to: END });
  assert.equal(report.period, 'weekly');
  assert.equal(report.coverage.status, 'complete');
  assert.equal(report.trend.comparable, true);
  assert.equal(report.trend.delta, 0);
  assert.match(report.markdown, /舆情周报/);
});

test('persistently applies topic and sentiment corrections and excludes mis-matches after re-fetch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-monitoring-'));
  const path = join(dir, 'pilot.sqlite');
  let db = new DatabaseSync(path);
  try {
    const initial = createMonitoringStore(db);
    const subscription = initial.saveSubscription({ brand: 'NEVERDIA', aliases: ['NDI'], sources: [JSON_URL] });
    const documents = new Map([[JSON_URL, jsonFeed([
      HISTORY,
      jsonItem('feedback', 'NEVERDIA 价格太贵'),
      jsonItem('false-positive', 'NDI 酒店功能反馈'),
    ])]]);
    await collect(initial, subscription, documents);
    const before = generateMonitoringReport(initial, subscription.id);
    assert.equal(before.sampleSize, 2);
    const item = new Map(initial.listItems(subscription.id).map((row) => [row.nativeId, row]));
    initial.reviewItem(subscription.id, item.get('feedback').id, { topics: ['support'] }, { now: END });
    initial.reviewItem(subscription.id, item.get('feedback').id, { sentiment: 'positive' }, { now: END });
    initial.reviewItem(subscription.id, item.get('false-positive').id, { excluded: true }, { now: END });
    db.close();

    db = new DatabaseSync(path);
    const reopened = createMonitoringStore(db);
    await collect(reopened, subscription, documents, { to: END, now: () => Date.parse(END) + 60_000 });
    const after = generateMonitoringReport(reopened, subscription.id);
    assert.equal(after.sampleSize, 1);
    assert.deepEqual(after.feedback.map(({ topic }) => topic), ['support']);
    assert.equal(after.events[0].evidence.id, item.get('feedback').id);
    assert.equal(after.events[0].evidence.sentiment, 'positive');
    assert.equal(after.events[0].evidence.review.reviewedAt, END);
    assert.match(after.markdown, /正向/);
    assert.doesNotMatch(after.markdown, /NDI 酒店/);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
