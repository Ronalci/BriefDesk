# BriefDesk 舆情监测试点

每份订阅监测一个品牌或公开主题。配置别名、竞品、排除词以及公开 RSS 2.0、Atom 和 JSON Feed 来源后，可以按日报或周报频率采集。报告提供结构化数据和可直接阅读的 Markdown。

## 创建订阅并生成报告

使用 Node.js 22.13 或更新版本，在仓库根目录运行 ESM 代码。将示例 Feed 地址换成试点地址。`createMonitoringStore(db)` 接受现有的 `DatabaseSync` 句柄，并调用 `ensureMonitoringSchema(db)` 按需创建四张 `monitoring_*` 表。

```js
import { DatabaseSync } from 'node:sqlite';
import { createMonitoringStore } from './src/monitoring/store.mjs';
import { collectMonitoring } from './src/monitoring/collector.mjs';
import { generateMonitoringReport } from './src/monitoring/analyzer.mjs';

const db = new DatabaseSync('briefdesk-monitoring.sqlite');
try {
  const store = createMonitoringStore(db);
  const subscription = store.saveSubscription({
    id: 'neverdia',
    brand: 'NEVERDIA',
    aliases: ['NDIA'],
    competitors: [{ name: 'NorthArc', aliases: ['北弧'] }],
    excludeTerms: ['招聘', 'Sponsored'],
    frequency: 'daily',
    sources: [
      { name: '公司公告', url: 'https://ir.example.com/feed.xml' },
      { name: '行业新闻', url: 'https://news.example.com/feed.json' },
    ],
  });
  await collectMonitoring(store, subscription.id);
  const report = generateMonitoringReport(store, subscription.id);
  console.log(report.markdown);
} finally {
  db.close();
}
```

- 订阅公开主题时填写 `name` 和匹配别名，`brand` 留空。排除词优先于品牌、主题和竞品匹配。匹配范围为条目的标题和正文。
- `saveSubscription` 用相同 `id` 更新配置。配置发生变化时建立新修订，报告用该修订的采集记录评估覆盖。
- `collectMonitoring` 默认立即采集。定时调用方可传 `onlyIfDue: true`，依据上次采集和订阅频率决定是否执行，并读取 `nextDueAt`。离线调用可注入兼容 `fetch` 的 `fetchRequest`、时钟 `now` 和等待函数 `sleep`。
- 日报窗口为 24 小时，周报窗口为七天。窗口含起点、截至终点前。采集可指定 `from` 和 `to`，报告可指定 `period` 和 `to`。默认取该修订最近一次采集所用的终点。按北京时间生成自然日简报时，可将次日零点（例如 `2026-06-06T00:00:00+08:00`）作为 `to`。

## 样本、证据和覆盖

- **证据归并。** 以原文 URL 为依据归并同一公告的媒体转述，保留各媒体条目的链接、时间和转述关系。没有原文链接的业绩预告，使用品牌、财务期间及营收增速区间寻找七天内的唯一候选。例如 NEVERDIA 上半年营收同比增速预告为 8%–12%，采到该公告和三篇转述时记录一份原创证据。仅采到转述时，报告标为原文待核对。评论和回复保留为独立的讨论样本。
- **来源标记。** 支持 Atom `rel="via"`、指向原帖的线程字段、RSS 条目内明确标注的原文链接和分类。可控的 JSON Feed 可用 `_briefdesk` 对象声明 `kind`（`original`、`repost`、`comment`、`reply`）、`original_url` 或 `reply_to_url`。缺少显式标记时使用标题和正文中的归因线索。
- **反馈口径。** `observedCount` 是窗口内的匹配条目数，包含转述。`sampleSize` 是本期首次出现的去重独立样本数，包含采到的原创、评论和回复。已收录的公告再次被转述时保留新出处。价格、质量、功能和售后采用关键词归类，同一条样本可命中多个维度，同时提及多个对象时显示「无法确认」。`events[].sources` 保留可复核的条目和标签。
- **覆盖口径。** 覆盖基于配置 Feed 的可见历史。来源有后续页、发布时间不明、最早可见发布时间晚于窗口起点，或请求出错时，报告列出受影响的来源和时间段。仅有更新时间的条目按该时间展示并标注。每个来源的采集记录保存在 SQLite 中，多个已覆盖的日窗口可以拼成周窗口。
- **限流与趋势。** 默认最多重试两次，等待遵循 `Retry-After`，最长自动等待 30 秒。超过自动等待预算时保留服务端给出的可重试时间。趋势比较等长的相邻窗口，要求两期的订阅范围一致、配置来源完整覆盖、转述原文可核对，且各自至少有五条独立样本。可以传入 `minSamples` 调整样本门槛。条件不足时报告展示样本数和原因。

## 人工复核

从 `report.events[].evidence`、`report.events[].sources` 或 `store.listItems(subscription.id)` 取得要纠正的条目 ID。修正按条目持久保存，重新采集和再次生成报告时自动生效。

```js
store.reviewItem(subscription.id, itemId, {
  topics: ['support'],
  sentiment: 'negative',
});

store.reviewItem(subscription.id, falseMatchId, { excluded: true });
```

`topics` 可填写 `price`、`quality`、`features`、`support`、`other` 或自定义主题。情绪可填写 `positive`、`neutral`、`negative` 或 `mixed`。将主题或情绪设为 `null` 可恢复规则判断，将 `excluded` 设为 `false` 可恢复符合订阅规则的条目。

## 离线验收

```sh
node --test test/monitoring.test.mjs
```
