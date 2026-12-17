import { coverageStatus, createSubscriptionMatcher } from './collector.mjs';
import { httpUrl, monitoringWindow } from './store.mjs';

const TOPICS = [
  ['price', /价格|定价|涨价|降价|太贵|便宜|性价比|\b(?:prices?|pricing|expensive|cheap|affordable|overpriced)\b/i],
  ['quality', /质量|品质|瑕疵|故障|耐用|做工|损坏|\b(?:quality|defects?|durab\w+|broken|reliability)\b/i],
  ['features', /功能|性能|续航|兼容|配置|易用|\b(?:features?|performance|compatib\w+|battery life|usability)\b/i],
  ['support', /售后|客服|退货|退款|保修|换货|维修|\b(?:support|warranty|refunds?|customer service|repairs?)\b/i],
];
const TOPIC_LABELS = new Map([['price', '价格'], ['quality', '质量'], ['features', '功能'], ['support', '售后'], ['other', '其他']]);
const KIND_LABELS = { original: '原创', repost: '转述', comment: '评论', reply: '回复' };
const SENTIMENT_LABELS = { positive: '正向', neutral: '中性', negative: '负向', mixed: '褒贬并存' };
const COVERAGE_LABELS = { complete: '完整覆盖', partial: '部分覆盖', failed: '采集失败', missing: '暂无覆盖记录' };
const REPOST_CUE = /^(?:[\[【]?(?:转载|转发|转述|repost(?:ed)?)[\]】:\s：]|RT\s+@)|(?:转述|转载|援引|引述|引用|据|根据)[^。！？]{0,80}(?:公告|财报|业绩预告|新闻稿|原文)|\b(?:cites?|citing|quoting|according to|as reported by)\b[^.!?]{0,100}\b(?:filing|announcement|release|guidance)\b|\b(?:forecast|guidance|outlook)\b[^.!?]{0,100}\bfrom\b[^.!?]{0,80}\b(?:filing|announcement|release)\b/i;
const NEGATED_PRAISE = /不(?:太|够)?(?:满意|好用|推荐)|\bnot\s+(?:very\s+)?(?:satisfied|great|recommend(?:ed)?)\b/gi;
const SAME_EVENT_MS = 7 * 86_400_000;
const TRIVIAL_FRAGMENT = /^#(?:$|:~:|(?:top|bottom|start|end|main|content|header|footer|nav|skip|page-top)$|(?:utm_|fbclid=|gclid=|ref=|source=|spm=))/i;

function canonicalUrl(value, options = {}) {
  const url = httpUrl(value);
  if (!url) return null;
  const keepAllFragments = options === true || Boolean(options?.keepAllFragments);
  const stripFragment = Boolean(options?.stripFragment);
  if (stripFragment) {
    url.hash = '';
  } else if (keepAllFragments) {
    if (!url.hash) url.hash = '';
  } else if (!url.hash || TRIVIAL_FRAGMENT.test(url.hash)) {
    url.hash = '';
  }
  for (const key of [...url.searchParams.keys()]) {
    if (/^(?:utm_.*|fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  return url.href;
}

function itemKind(item) {
  if (item.kindHint) return item.kindHint;
  if (item.replyToUrl || /^(?:回复|re)\s*[:：]/i.test(item.title)) return 'reply';
  if (/^(?:评论|comment)\s*[:：]/i.test(item.title)) return 'comment';
  if (item.originalUrl && canonicalUrl(item.originalUrl) !== canonicalUrl(item.url)) return 'repost';
  return REPOST_CUE.test(item.title + ' ' + item.text) ? 'repost' : 'original';
}

function itemSentiment(text) {
  const withoutNegation = text.replace(NEGATED_PRAISE, '');
  const positive = /满意|好用|好评|推荐|出色|优秀|\b(?:great|excellent|love|satisfied|recommend)\b/i.test(withoutNegation);
  const negative = withoutNegation !== text
    || /难用|差评|失望|糟糕|投诉|坏了|太贵|很差|\b(?:terrible|awful|disappointed|broken|worst|dissatisfied)\b/i.test(text);
  if (positive && negative) return 'mixed';
  if (positive) return 'positive';
  if (negative) return 'negative';
  return 'neutral';
}

function analyzeItems(items, subscription) {
  const match = createSubscriptionMatcher(subscription);
  const allowed = new Set(subscription.sources.map(({ url }) => url));
  const analyzed = [];
  for (const item of items) {
    const staleReview = Boolean(item.staleReview || item.review?.staleReview);
    const activeReview = item.review && !staleReview ? item.review : null;
    if (!allowed.has(item.sourceUrl) || activeReview?.excluded) continue;
    const { matched, subjects } = match(item);
    if (!matched) continue;
    const text = (item.title + ' ' + item.text).normalize('NFKC');
    const topics = TOPICS.filter(([, pattern]) => pattern.test(text)).map(([topic]) => topic);
    const kind = itemKind(item);
    analyzed.push({
      ...item,
      staleReview,
      kind,
      originalUrl: item.originalUrl ?? (kind === 'repost' ? item.externalUrl ?? null : null),
      topics: activeReview?.topics ?? (topics.length ? topics : ['other']),
      subject: subjects.length === 1 ? subjects[0] : { type: 'unknown', name: null },
      sentiment: activeReview?.sentiment ?? itemSentiment(text),
    });
  }
  return analyzed;
}

function guidanceSignature(item) {
  if (item.subject.type === 'unknown') return null;
  const text = (item.title + ' ' + item.text).normalize('NFKC');
  if (!/(?:业绩|营收|收入)(?:预告|指引|展望)|\b(?:guidance|forecast|outlook)\b/i.test(text)
    || !/营收|营业收入|\brevenue\b/i.test(text)
    || !/预增|增长|增速|\b(?:growth|increase)\b/i.test(text)
    || /环比|下滑|下降|\b(?:quarter[- ]over[- ]quarter|qoq|decline|decrease)\b/i.test(text)) return null;

  const periods = [
    ['H1', /上半年|\b(?:first[- ]half|h1)\b/i],
    ['H2', /下半年|\b(?:second[- ]half|h2)\b/i],
    ['Q1', /一季度|第一季|\b(?:first[- ]quarter|q1)\b/i],
    ['Q2', /二季度|第二季|\b(?:second[- ]quarter|q2)\b/i],
    ['Q3', /三季度|第三季|\b(?:third[- ]quarter|q3)\b/i],
    ['Q4', /四季度|第四季|\b(?:fourth[- ]quarter|q4)\b/i],
  ].filter(([, pattern]) => pattern.test(text));
  const years = new Set(text.match(/\b20\d{2}\b/g));
  const ranges = new Set([...text.matchAll(/(\d+(?:\.\d+)?)\s*%?\s*(?:[-–—−~至到]|\bto\b)\s*(\d+(?:\.\d+)?)\s*%/gi)]
    .map(([, low, high]) => Number(low) + '–' + Number(high)));
  if (periods.length !== 1 || years.size > 1 || ranges.size !== 1) return null;
  return JSON.stringify([
    item.subject.name, [...years][0] ?? item.publishedAt.slice(0, 4), periods[0][0], [...ranges][0],
  ]);
}

function traceOriginal(url, targets) {
  const chain = [];
  while (targets.get(url)?.size === 1) {
    const cycle = chain.indexOf(url);
    if (cycle !== -1) return { key: 'cycle:' + chain.slice(cycle).sort()[0], url: null };
    chain.push(url);
    [url] = targets.get(url);
  }
  return { key: url, url };
}

function compareDate(a, b) {
  return a.publishedAt.localeCompare(b.publishedAt) || a.id - b.id;
}

function groupByProvenance(items) {
  const knownItemUrls = new Set();
  for (const item of items) {
    const own = canonicalUrl(item.url);
    if (own) knownItemUrls.add(own);
  }
  const resolveOriginUrl = (value) => {
    const exact = canonicalUrl(value);
    if (!exact) return null;
    if (knownItemUrls.has(exact)) return exact;
    const base = canonicalUrl(value, { stripFragment: true });
    if (base && base !== exact && knownItemUrls.has(base)) return base;
    return exact;
  };
  const targets = new Map();
  const reprintUrls = new Set();
  for (const item of items.filter(({ kind }) => kind === 'repost')) {
    const own = canonicalUrl(item.url);
    const origin = resolveOriginUrl(item.originalUrl);
    if (!own) continue;
    reprintUrls.add(own);
    if (!origin || own === origin) continue;
    if (!targets.has(own)) targets.set(own, new Set());
    targets.get(own).add(origin);
  }
  const groups = new Map();
  for (const entry of items) {
    let item = entry;
    let key = 'item:' + item.id;
    let originalUrl = null;
    if (item.kind === 'comment' || item.kind === 'reply') {
      const permalink = canonicalUrl(item.url, { keepAllFragments: true });
      const parent = canonicalUrl(item.replyToUrl, { keepAllFragments: true });
      if (permalink && (parent || new URL(permalink).hash) && permalink !== parent) key = 'discussion:' + permalink;
    } else {
      const own = canonicalUrl(item.url);
      if (item.kind === 'original' && item.kindHint !== 'original' && reprintUrls.has(own)) {
        item = { ...item, kind: 'repost' };
      }
      const origin = item.kind === 'repost' ? resolveOriginUrl(item.originalUrl) : null;
      const root = traceOriginal(own ?? origin, targets);
      key = root.key ?? key;
      if (root.url && root.url !== own) originalUrl = root.url;
    }
    if (!groups.has(key)) groups.set(key, { entries: [], originalUrl: null });
    const group = groups.get(key);
    group.entries.push(item);
    group.originalUrl ??= originalUrl;
  }
  return [...groups.values()];
}

function groupAnnouncements(groups) {
  const anchors = new Map();
  const unlinked = [];
  const retained = [];
  for (const group of groups) {
    if (!group.originalUrl && group.entries.every(({ kind }) => kind === 'repost')) {
      unlinked.push(group);
      continue;
    }
    retained.push(group);
    for (const item of group.entries) {
      if (item.kind !== 'original' && item.kind !== 'repost') continue;
      const signature = guidanceSignature(item);
      if (!signature) continue;
      if (!anchors.has(signature)) anchors.set(signature, []);
      anchors.get(signature).push({ group, at: Date.parse(item.publishedAt) });
    }
  }
  const unverified = new Map();
  for (const group of unlinked) {
    const signatures = new Set(group.entries.map(guidanceSignature).filter(Boolean));
    if (signatures.size === 1) {
      const [signature] = signatures;
      const at = Date.parse(group.entries[0].publishedAt);
      const candidates = new Set((anchors.get(signature) ?? [])
        .filter((anchor) => anchor.at <= at && at - anchor.at <= SAME_EVENT_MS)
        .map((anchor) => anchor.group));
      const fallback = unverified.get(signature);
      const target = candidates.size === 1 ? [...candidates][0]
        : candidates.size === 0 && fallback && at - fallback.at <= SAME_EVENT_MS ? fallback.group : null;
      if (target) {
        for (const item of group.entries) target.entries.push({ ...item, inferredOrigin: true });
        continue;
      }
      if (candidates.size === 0) unverified.set(signature, { group, at });
    }
    retained.push(group);
  }
  return retained;
}

function summarizePeriod(groups, { from, to }) {
  let observedCount = 0;
  const events = [];
  const feedback = new Map();
  for (const group of groups) {
    const entries = group.entries.filter(({ publishedAt }) => publishedAt < to).sort(compareDate);
    const visible = entries.filter(({ publishedAt }) => publishedAt >= from);
    if (!visible.length) continue;

    observedCount += visible.length;
    const independent = entries.filter(({ kind }) => kind !== 'repost');
    const evidence = independent.find(({ review }) => review && !review.staleReview && (review.topics != null || review.sentiment != null))
      ?? independent[0] ?? null;
    const newSample = Boolean(independent[0]?.publishedAt >= from);
    const originalUrl = evidence?.kind === 'original' ? evidence.url ?? group.originalUrl : group.originalUrl;
    const evidenceStatus = evidence ? 'collected' : originalUrl ? 'referenced' : 'unverified';
    events.push({
      firstAt: entries[0].publishedAt,
      latestAt: visible.at(-1).publishedAt,
      newSample,
      evidence,
      evidenceStatus,
      originalUrl,
      repostCount: visible.filter(({ kind }) => kind === 'repost').length,
      sources: entries,
    });
    if (newSample) {
      for (const topic of evidence.topics) {
        if (!feedback.has(topic)) feedback.set(topic, {
          topic, count: 0, subjects: { own: 0, competitor: 0, unknown: 0 }, samples: [],
        });
        const stats = feedback.get(topic);
        stats.count += 1;
        stats.subjects[evidence.subject.type] += 1;
        if (stats.samples.length < 3) stats.samples.push(evidence);
      }
    }
  }
  return {
    observedCount,
    sampleSize: events.filter(({ newSample }) => newSample).length,
    originalEvidenceCount: events.filter(({ newSample, evidence }) => newSample && evidence.kind === 'original').length,
    pendingEvidenceCount: events.filter(({ evidence }) => !evidence).length,
    staleReviewCount: events.filter(({ sources }) => sources.some((s) => s.staleReview)).length,
    events: events.sort((a, b) => b.latestAt.localeCompare(a.latestAt)),
    feedback: [...feedback.values()].sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic)),
  };
}

function coverageGaps(window, covered) {
  let cursor = window.from;
  const gaps = [];
  for (const { from, to } of covered.sort((a, b) => a.from.localeCompare(b.from))) {
    if (to <= cursor) continue;
    if (from > cursor) gaps.push({ from: cursor, to: from });
    cursor = to;
    if (cursor >= window.to) break;
  }
  if (cursor < window.to) gaps.push({ from: cursor, to: window.to });
  return gaps;
}

function describeCoverage(subscription, runs, window) {
  const sources = subscription.sources.map((source) => {
    const outcomes = runs.flatMap((run) => {
      if (run.from >= window.to || run.to <= window.from) return [];
      const outcome = run.sources.find(({ url }) => url === source.url);
      return outcome ? [{ from: run.from, to: run.to, ...outcome }] : [];
    });
    const gaps = coverageGaps(window, outcomes.filter(({ status }) => status === 'complete'));
    const reasons = new Set(outcomes.flatMap((outcome) => outcome.reasons.map(({ message }) => message)));
    let status = coverageStatus(outcomes);
    if (!gaps.length) status = 'complete';
    else if (status === 'complete') status = 'partial';
    return {
      ...source,
      status,
      gaps,
      reasons: gaps.length ? [...reasons] : [],
      outcomes,
    };
  });
  return { status: coverageStatus(sources), sources };
}

function comparePeriods(current, previous, minSamples) {
  const reasons = [];
  if (current.coverage.status !== 'complete') reasons.push('本期采集覆盖有缺口');
  if (previous.coverage.status !== 'complete') reasons.push('上一期采集覆盖有缺口');
  if (current.sampleSize < minSamples || previous.sampleSize < minSamples) {
    reasons.push('每期至少需要 ' + minSamples + ' 条独立样本');
  }
  if (current.pendingEvidenceCount || previous.pendingEvidenceCount) reasons.push('存在待核对原文的转述');
  return {
    comparable: reasons.length === 0,
    minSamples,
    currentCount: current.sampleSize,
    previousCount: previous.sampleSize,
    reasons,
    ...(reasons.length ? {} : { delta: current.sampleSize - previous.sampleSize }),
  };
}

function markdownText(text) {
  return text.replace(/\s+/g, ' ').replace(/&/g, '&amp;').replace(/[\\`*_[\]<>~]/g, '\\$&');
}

function link(label, url) {
  return url ? '[' + label + '](<' + url + '>)' : label;
}

function renderReport(report) {
  const { period, window, coverage, trend } = report;
  const kind = period === 'daily' ? '日报' : '周报';
  const lines = [
    '# ' + markdownText(report.name) + '舆情' + kind,
    '',
    window.from + ' 至 ' + window.to + '（含起点）',
    '',
    '## 覆盖情况',
    '',
    COVERAGE_LABELS[coverage.status] + '。统计范围为配置 Feed 返回的可见条目。',
    '',
  ];
  for (const source of coverage.sources) {
    const gaps = source.gaps.map(({ from, to }) => from + ' 至 ' + to);
    const details = [COVERAGE_LABELS[source.status], ...source.reasons];
    if (gaps.length) details.push('覆盖缺口 ' + gaps.join('、'));
    lines.push('- ' + details.map(markdownText).join(' · ') + '。' + link(markdownText(source.name), source.url));
  }
  lines.push(
    '', '## 新增讨论', '',
    '本期匹配 ' + report.observedCount + ' 条，去重后新增独立样本 ' + report.sampleSize
      + ' 条，其中原创证据 ' + report.originalEvidenceCount + ' 份。待核对原文的转述 ' + report.pendingEvidenceCount + ' 组。',
    '', '## 反馈归类', '',
  );
  if (!report.feedback.length) lines.push('本期独立样本暂无反馈归类。');
  for (const { topic, count, subjects } of report.feedback) {
    lines.push('- ' + markdownText(TOPIC_LABELS.get(topic) ?? topic) + ' ' + count + ' 条（自有品牌 '
      + subjects.own + ' · 竞品 ' + subjects.competitor + ' · 无法确认 ' + subjects.unknown + '）');
  }
  lines.push('', '## 代表性原帖', '');
  if (!report.events.length) lines.push('已采样本中暂无匹配条目。');
  for (const event of report.events.slice(0, 5)) {
    const item = event.evidence ?? event.sources.at(-1);
    const parts = [KIND_LABELS[item.kind], item.publishedAt];
    if (item.dateBasis === 'updated') parts.push('更新时间');
    if (event.evidence) parts.push(SENTIMENT_LABELS[item.sentiment]);
    else parts.push('原文待核对');
    if (event.repostCount) parts.push('本期 ' + event.repostCount + ' 条转述');
    if (item.text) parts.push(markdownText(item.text.length > 160 ? item.text.slice(0, 159) + '…' : item.text));
    parts.push(link(markdownText(item.title || item.sourceUrl), item.url));
    if (!event.evidence && event.originalUrl) parts.push(link('转述所引原文', event.originalUrl));
    lines.push('- ' + parts.join(' · '));
  }
  lines.push('', '## 趋势', '');
  lines.push('本期 ' + trend.currentCount + ' 条新增独立样本，上一期 ' + trend.previousCount + ' 条。');
  lines.push('上一期窗口 ' + trend.previousWindow.from + ' 至 ' + trend.previousWindow.to + '。');
  if (trend.comparable) lines.push('两期采样口径可比，新增样本数差值 ' + trend.delta + ' 条。');
  else lines.push('趋势暂不可比。' + trend.reasons.join('，') + '。');
  return lines.join('\n') + '\n';
}

export function generateMonitoringReport(store, subscriptionId, { period, to, minSamples = 5, now = Date.now() } = {}) {
  const subscription = store.getSubscription(subscriptionId);
  if (!subscription) throw new Error('Monitoring subscription not found');
  if (!Number.isSafeInteger(minSamples) || minSamples < 1) throw new RangeError('Invalid minSamples');
  const reportPeriod = period ?? subscription.frequency;
  const end = to ?? store.latestRun(subscriptionId, subscription.revision)?.to ?? now;
  const window = monitoringWindow(reportPeriod, { to: end });
  const previousWindow = monitoringWindow(reportPeriod, { to: window.from });
  const runs = store.listRuns(subscriptionId, subscription.revision, { from: previousWindow.from, to: window.to });
  const latest = new Map();
  for (const run of runs) {
    const key = run.from + '/' + run.to;
    if (!latest.has(key)) latest.set(key, run);
  }
  const snapshots = [...latest.values()];
  const items = analyzeItems(
    store.listItems(subscriptionId, { before: window.to, includeHistory: false }),
    subscription,
  );
  const groups = groupAnnouncements(groupByProvenance(items));
  const current = { ...summarizePeriod(groups, window), coverage: describeCoverage(subscription, snapshots, window) };
  const previous = { ...summarizePeriod(groups, previousWindow), coverage: describeCoverage(subscription, snapshots, previousWindow) };
  const report = {
    subscriptionId,
    name: subscription.name,
    revision: subscription.revision,
    period: reportPeriod,
    window,
    ...current,
    trend: {
      ...comparePeriods(current, previous, minSamples),
      previousWindow,
      previousCoverage: previous.coverage,
    },
  };
  return { ...report, markdown: renderReport(report) };
}
