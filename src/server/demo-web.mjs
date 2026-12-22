import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from '../db/store.mjs';
import { syncMsGraphCalendar } from '../collectors/msgraph-calendar.mjs';
import { createProvider } from '../model/provider.mjs';
import { createFeishuNotifier } from '../notify/feishu-notifier.mjs';
import { listNotificationRules, runNotificationSchedule, upsertNotificationRule } from '../notify/scheduler.mjs';
import { buildApp } from './app.mjs';
import { processNextJob } from './worker.mjs';

const DEMO_DEFAULT_HOST = '127.0.0.1';
const DEMO_DEFAULT_PORT = 3456;

const COLIN_EMAIL_TEXT =
  'Hi Andy，\n\n我们正在推进 Project Cobalt 的结构方案。希望比较溢价、票息和下行保护。请把不同融资规模下的稀释影响一起放进对照表，方便我们内部讨论。如果本周能给初版，我会先约团队过一轮。\n\n谢谢，\nColin';
const COLIN_FEISHU_TEXT = '“Any update on the structure analysis?”';
const COLIN_WECOM_TEXT =
  'Colin R.: 刚在飞书群也问了一下，Cobalt 结构分析初版大概什么时候方便给到我们团队？';

const COLETTE_EMAIL_1_TEXT =
  'Hi Andy,\n\nI need a revised term sheet with a tighter premium; the current 30–35% range is too wide for the board. The bigger issue is dilution — we want net-share-settlement. Can you turn the revised sheet around this week?\n\nBest,\nColette';
const COLETTE_FEISHU_INTERNAL_TEXT =
  '内部口径已确认：Project Atlas 同意采用净额股份结算方案，可以在回复 Colette 的邮件中直接确认。';
const COLETTE_EMAIL_2_TEXT =
  'Hi Andy,\n\nPlease send the revised term sheet this week so the board can review it.\n\nBest,\nColette';

const JEAN_FEISHU_TEXT =
  '计划在首轮尽调完成后提交投委会，希望财务负责人和法务一起参加处理报告里的问题。\n(Planning to submit to IC after initial DD — would like Finance & Legal to review the 3 open items together.)';
const JEAN_DD_EMAIL_TEXT =
  '[第 4 页] 前五大客户贡献过半收入。请补充主要客户的合同到期时间及过去两年的续约情况。\n' +
  '[第 7 页] 请提供本轮融资后的股权结构，并注明拟预留的期权池比例。\n' +
  '[第 10 页] 请确认外包开发涉及的核心软件交付物已完成知识产权转让。';

const MAYA_EMAIL_TEXT =
  'Hi Andy,\n\nFYI — NEVERDIA 将于今早 07:30 在官网发布上半年业绩预告（营收同比增速口径），欢迎随时同步市场预期反馈。\n\nBest,\nMaya';
const NEVERDIA_FILING_TEXT = 'NEVERDIA 官网正式公告：公司预计上半年营业收入同比增长 8%–12%。';
const NEVERDIA_CNINFO_TEXT =
  '巨潮资讯报道援引 NEVERDIA 官网公告，预告上半年营收同比增长 8%–12%。';
const NEVERDIA_REUTERS_TEXT =
  'Reuters reports the same 8%–12% first-half revenue growth guidance from NEVERDIA’s website filing.';
const NEVERDIA_BLOOMBERG_TEXT =
  'Bloomberg reports the same guidance, citing NEVERDIA’s official website announcement.';

export function isLoopbackHost(host) {
  const normalized = String(host || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!normalized) return false;
  if (normalized === 'localhost' || normalized === '::1' || normalized === '::ffff:127.0.0.1') {
    return true;
  }
  const ipv4Match = normalized.match(/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4Match) return false;
  return ipv4Match.slice(1).every((part) => {
    const n = Number(part);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function formatHostForUrl(host) {
  const clean = String(host || DEMO_DEFAULT_HOST).trim();
  if (clean.includes(':') && !clean.startsWith('[')) {
    return `[${clean}]`;
  }
  return clean;
}

function buildScenarioPayloads({ seedDate }) {
  return [
    {
      dedupeKey: 'demo:judge:cobalt',
      payload: {
        connectionId: 'conn_demo_outlook',
        projectId: 'proj_demo_cobalt',
        publishKey: 'wi:demo:cobalt',
        sourceVersionIds: ['sv_demo_cobalt_email', 'sv_demo_cobalt_feishu'],
        allowedSourceIds: ['sv_demo_cobalt_email', 'sv_demo_cobalt_feishu'],
        goal: '推进对方团队评估 Project Cobalt 结构方案',
        suggestedFollowupTime: '今天 14:00',
        knownReplyStatus: null,
        firstDraftReady: null,
        mockHints: {
          extractions: {
            sv_demo_cobalt_email: {
              sourceId: 'sv_demo_cobalt_email',
              version: 1,
              channel: 'email',
              sender: 'Colin Ryan',
              date: '2026-05-27',
              facts: ['Colin 正在推进 Project Cobalt 的结构方案'],
              requests: ['比较溢价、票息和下行保护，并把不同融资规模下的稀释影响放进对照表'],
              conditions: ['如果本周能给初版，我会先约团队过一轮。'],
              commitments: [],
              customerDeadline: null,
              risks: [],
              unknowns: ['尚无已发送邮件确认是否已回复'],
              citations: [
                { sourceId: 'sv_demo_cobalt_email', version: 1, quote: '希望比较溢价、票息和下行保护。' },
                { sourceId: 'sv_demo_cobalt_email', version: 1, quote: '如果本周能给初版，我会先约团队过一轮。' },
              ],
            },
            sv_demo_cobalt_feishu: {
              sourceId: 'sv_demo_cobalt_feishu',
              version: 1,
              channel: 'feishu',
              sender: 'Colin Ryan',
              date: '2026-06-04',
              facts: ['Colin 在飞书项目群追问结构分析进展'],
              requests: ['Any update on the structure analysis?'],
              conditions: [],
              commitments: [],
              customerDeadline: null,
              risks: ['距离 5 月 27 日首封邮件已过去 8 天'],
              unknowns: ['尚不清楚是否已有线下或邮件回复'],
              citations: [
                { sourceId: 'sv_demo_cobalt_feishu', version: 1, quote: 'Any update on the structure analysis?' },
              ],
            },
          },
          summary: {
            title: '待跟进 · Colin Ryan 追问 Project Cobalt 结构分析进展',
            summary:
              'Colin 5 月 27 日通过 Outlook 邮件提出 Cobalt 结构方案（溢价、票息、下行保护及稀释对照表），6 月 4 日在飞书项目群追问进展，两次沟通相隔 8 天。缺少已发送邮件记录，回复状态待确认。',
            person: 'Colin Ryan',
            project: 'Project Cobalt',
            customerDeadline: null,
            suggestedFollowupTime: '今天 14:00',
            replyStatus: null,
            hasExternalCommitment: false,
            conflictNotes: [],
            unknowns: ['缺少 Outlook 已发送邮件记录，是否已实质回复待确认'],
            recommendation: '系统建议今天 14:00 前优先核对 Outlook 已发送记录，再向 Colin 同步进展。',
            strategy: '若尚未实质回复，先说明下行保护框架，再补溢价、票息与不同融资规模下的稀释对照表。',
            nextStep: '核对 Outlook 已发送邮件并草拟 Cobalt 结构分析进展回复。',
            riskTriggers: [],
            citations: [
              { sourceId: 'sv_demo_cobalt_email', version: 1, quote: '希望比较溢价、票息和下行保护。' },
              { sourceId: 'sv_demo_cobalt_email', version: 1, quote: '如果本周能给初版，我会先约团队过一轮。' },
              { sourceId: 'sv_demo_cobalt_feishu', version: 1, quote: 'Any update on the structure analysis?' },
            ],
          },
        },
      },
    },
    {
      dedupeKey: 'demo:judge:atlas',
      payload: {
        connectionId: 'conn_demo_outlook',
        projectId: 'proj_demo_atlas',
        publishKey: 'wi:demo:atlas',
        sourceVersionIds: ['sv_demo_atlas_email_1', 'sv_demo_atlas_feishu', 'sv_demo_atlas_email_2'],
        allowedSourceIds: ['sv_demo_atlas_email_1', 'sv_demo_atlas_feishu', 'sv_demo_atlas_email_2'],
        goal: '推进 Project Atlas 修订版条款清单交付',
        suggestedFollowupTime: '今天 10:30',
        knownReplyStatus: 'awaiting_reply',
        firstDraftReady: true,
        mockHints: {
          extractions: {
            sv_demo_atlas_email_1: {
              sourceId: 'sv_demo_atlas_email_1',
              version: 1,
              channel: 'email',
              sender: 'Colette Lin',
              date: '2026-05-28',
              facts: ['Colette 希望收窄 30–35% 转股溢价区间并采用净额股份结算（net-share-settlement）'],
              requests: ['提交修订版条款清单（revised term sheet）'],
              conditions: [],
              commitments: [],
              customerDeadline: '本周 (this week)',
              risks: [],
              unknowns: [],
              citations: [
                {
                  sourceId: 'sv_demo_atlas_email_1',
                  version: 1,
                  quote: 'The bigger issue is dilution — we want net-share-settlement.',
                },
              ],
            },
            sv_demo_atlas_feishu: {
              sourceId: 'sv_demo_atlas_feishu',
              version: 1,
              channel: 'feishu',
              sender: '项目负责人（Atlas）',
              date: '2026-06-04',
              facts: ['飞书内部口径已确认 Project Atlas 同意采用净额股份结算方案'],
              requests: [],
              conditions: [],
              commitments: ['可在回复 Colette 的邮件中直接确认净额股份结算方案'],
              customerDeadline: null,
              risks: [],
              unknowns: [],
              citations: [
                {
                  sourceId: 'sv_demo_atlas_feishu',
                  version: 1,
                  quote: 'Project Atlas 同意采用净额股份结算方案，可以在回复 Colette 的邮件中直接确认。',
                },
              ],
            },
            sv_demo_atlas_email_2: {
              sourceId: 'sv_demo_atlas_email_2',
              version: 1,
              channel: 'email',
              sender: 'Colette Lin',
              date: seedDate,
              facts: ['Colette 再次邮件催促本周发出修订版条款清单以便董事会审阅'],
              requests: ['Please send the revised term sheet this week so the board can review it.'],
              conditions: [],
              commitments: [],
              customerDeadline: '本周 (this week)',
              risks: [],
              unknowns: [],
              citations: [
                {
                  sourceId: 'sv_demo_atlas_email_2',
                  version: 1,
                  quote: 'Please send the revised term sheet this week so the board can review it.',
                },
              ],
            },
          },
          summary: {
            title: '待处理 · 给 Colette Lin 发送 Project Atlas 修订版条款清单',
            summary:
              'Colette 邮件要求收窄 30–35% 溢价区间并采用净额股份结算，且飞书项目群已确认内部口径可直接回复。客户明确期望为「本周 (this week)」，10:30 为系统建议处理时间。',
            person: 'Colette Lin',
            project: 'Project Atlas',
            customerDeadline: '本周 (this week)',
            suggestedFollowupTime: '今天 10:30',
            replyStatus: 'awaiting_reply',
            hasExternalCommitment: true,
            conflictNotes: [],
            unknowns: [],
            recommendation: '系统建议今天 10:30 前发出修订版条款清单（客户期望期限：本周）。',
            strategy: '依据飞书已确认口径，在邮件中明确同意净额股份结算方案并给出收窄后的溢价区间。',
            nextStep: '生成并核对回复草稿后，在 Outlook 原线程回复 Colette Lin。',
            riskTriggers: ['external_commitment'],
            citations: [
              {
                sourceId: 'sv_demo_atlas_email_1',
                version: 1,
                quote: 'The bigger issue is dilution — we want net-share-settlement.',
              },
              {
                sourceId: 'sv_demo_atlas_feishu',
                version: 1,
                quote: 'Project Atlas 同意采用净额股份结算方案，可以在回复 Colette 的邮件中直接确认。',
              },
              {
                sourceId: 'sv_demo_atlas_email_2',
                version: 1,
                quote: 'Please send the revised term sheet this week so the board can review it.',
              },
            ],
          },
        },
      },
    },
    {
      dedupeKey: 'demo:judge:beacon',
      payload: {
        connectionId: 'conn_demo_outlook',
        projectId: 'proj_demo_beacon',
        publishKey: 'wi:demo:beacon',
        sourceVersionIds: ['sv_demo_beacon_feishu', 'sv_demo_beacon_email'],
        allowedSourceIds: ['sv_demo_beacon_feishu', 'sv_demo_beacon_email'],
        goal: '配合澄湾家族办公室完成 Project Beacon 首轮尽调',
        suggestedFollowupTime: null,
        knownReplyStatus: null,
        firstDraftReady: false,
        defaultVerificationAction:
          '先由财务补充前五大客户续约表及股权/期权池结构，法务核查外包软件知识产权转让证明后，再约 Jean Park 推进投委会节奏。',
        mockHints: {
          extractions: {
            sv_demo_beacon_feishu: {
              sourceId: 'sv_demo_beacon_feishu',
              version: 1,
              channel: 'feishu',
              sender: 'Jean Park',
              date: '2026-06-04',
              facts: ['Jean 计划在首轮尽调完成后提交投委会（尚未形成最终投资决定）'],
              requests: ['希望财务负责人和法务一起参加处理尽调报告问题'],
              conditions: ['首轮尽调完成后提交投委会'],
              commitments: [],
              customerDeadline: null,
              risks: [],
              unknowns: ['最终投资意向仍待投委会审议确认'],
              citations: [
                { sourceId: 'sv_demo_beacon_feishu', version: 1, quote: '计划在首轮尽调完成后提交投委会' },
              ],
            },
            sv_demo_beacon_email: {
              sourceId: 'sv_demo_beacon_email',
              version: 1,
              channel: 'email',
              sender: 'Jean Park',
              date: seedDate,
              facts: ['尽调报告提出 3 项待确认事项：前五大客户集中度与续约、股权与期权池比例、外包软件知识产权转让'],
              requests: [
                '补充主要客户合同到期时间与近两年续约情况',
                '提供本轮融资后股权结构及拟预留期权池比例',
                '确认外包核心软件交付物已完成知识产权转让',
              ],
              conditions: [],
              commitments: [],
              customerDeadline: null,
              risks: ['3 项尽调材料尚未齐备，包含未解析 PDF 完整附件'],
              unknowns: ['财务及法务材料齐备时间尚未确认'],
              citations: [
                {
                  sourceId: 'sv_demo_beacon_email',
                  version: 1,
                  quote: '前五大客户贡献过半收入。请补充主要客户的合同到期时间及过去两年的续约情况。',
                },
                {
                  sourceId: 'sv_demo_beacon_email',
                  version: 1,
                  quote: '请提供本轮融资后的股权结构，并注明拟预留的期权池比例。',
                },
                {
                  sourceId: 'sv_demo_beacon_email',
                  version: 1,
                  quote: '请确认外包开发涉及的核心软件交付物已完成知识产权转让。',
                },
              ],
            },
          },
          summary: {
            title: '待核实 · Jean Park（Beacon DD）3 项尽调待确认事项',
            summary:
              'Jean Park 发来首轮尽调报告，围绕前五大客户续约、融资后股权/期权池比例与外包软件知识产权转让提出 3 项待核查问题。原文仅提及「计划提交投委会」，不代表已决定投资，且 3 项答复材料尚未齐备。',
            person: 'Jean Park',
            project: 'Project Beacon',
            customerDeadline: null,
            suggestedFollowupTime: null,
            replyStatus: null,
            hasExternalCommitment: true,
            conflictNotes: [],
            unknowns: [
              '最终投资意向仍待投委会审议确认（仅计划提交投委会）',
              '财务与法务 3 项尽调材料尚未齐备，暂不可对外承诺提交时间',
            ],
            recommendation: '先组织财务与法务逐项核查尽调报告第 4、7、10 页问题，再约 Jean Park 同步答复节奏。',
            strategy: '财务整理前五大客户续约与股权/期权池明细，法务核验外包软件 IP 转让协议原件。',
            nextStep: '查看原邮件 PDF 附件并与财务、法务核对 3 项尽调清单。',
            riskTriggers: ['external_commitment', 'unresolved_unknowns'],
            citations: [
              { sourceId: 'sv_demo_beacon_feishu', version: 1, quote: '计划在首轮尽调完成后提交投委会' },
              {
                sourceId: 'sv_demo_beacon_email',
                version: 1,
                quote: '前五大客户贡献过半收入。请补充主要客户的合同到期时间及过去两年的续约情况。',
              },
              {
                sourceId: 'sv_demo_beacon_email',
                version: 1,
                quote: '请提供本轮融资后的股权结构，并注明拟预留的期权池比例。',
              },
              {
                sourceId: 'sv_demo_beacon_email',
                version: 1,
                quote: '请确认外包开发涉及的核心软件交付物已完成知识产权转让。',
              },
            ],
          },
        },
      },
    },
    {
      dedupeKey: 'demo:judge:neverdia',
      payload: {
        connectionId: 'conn_demo_public',
        projectId: 'proj_demo_neverdia',
        publishKey: 'wi:demo:neverdia',
        sourceVersionIds: [
          'sv_demo_neverdia_maya_email',
          'sv_demo_neverdia_filing',
          'sv_demo_neverdia_cninfo',
          'sv_demo_neverdia_reuters',
          'sv_demo_neverdia_bloomberg',
        ],
        allowedSourceIds: [
          'sv_demo_neverdia_maya_email',
          'sv_demo_neverdia_filing',
          'sv_demo_neverdia_cninfo',
          'sv_demo_neverdia_reuters',
          'sv_demo_neverdia_bloomberg',
        ],
        goal: '跟踪 NEVERDIA 上半年业绩预告并评估是否联系管理层',
        suggestedFollowupTime: null,
        knownReplyStatus: null,
        firstDraftReady: null,
        mockHints: {
          extractions: {
            sv_demo_neverdia_filing: {
              sourceId: 'sv_demo_neverdia_filing',
              version: 1,
              channel: 'public',
              sender: 'NEVERDIA IR 官网公告',
              date: seedDate,
              facts: ['NEVERDIA 官网预告上半年营业收入同比增长 8%–12%（为营收增速口径，非净利润）'],
              requests: [],
              conditions: [],
              commitments: [],
              customerDeadline: null,
              risks: [],
              unknowns: ['尚不确定 8%–12% 营收增速是否符合市场预期'],
              citations: [
                {
                  sourceId: 'sv_demo_neverdia_filing',
                  version: 1,
                  quote: '公司预计上半年营业收入同比增长 8%–12%。',
                },
              ],
            },
          },
          summary: {
            title: '公开动态 · NEVERDIA 发布上半年营收预告（同比增 8%–12%）',
            summary:
              'NEVERDIA 官网公告预计上半年营业收入同比增长 8%–12%。巨潮资讯、Reuters、Bloomberg 3 篇媒体报道均为同源转述，无新增事实，已自动归并为 1 条原始官方证据。',
            person: 'Maya Chen',
            project: 'NEVERDIA 业绩追踪',
            customerDeadline: null,
            suggestedFollowupTime: null,
            replyStatus: null,
            hasExternalCommitment: false,
            conflictNotes: [],
            unknowns: ['尚不确定 8%–12% 营收增速与市场一致预期的偏差'],
            recommendation: '先联系 Maya Chen 核实市场预期对比，再决定是否安排管理层沟通。',
            strategy: '以官网原始公告口径（营业收入同比增速 8%–12%）为准，避免受重复转述报道放大噪音。',
            nextStep: '向 Maya Chen 询问上半年营收指引对应的市场预期反馈。',
            riskTriggers: [],
            citations: [
              {
                sourceId: 'sv_demo_neverdia_filing',
                version: 1,
                quote: '公司预计上半年营业收入同比增长 8%–12%。',
              },
            ],
          },
        },
      },
    },
  ];
}

/**
 * Idempotently seed a realistic BriefDesk interactive demo workspace:
 * - 4 connections (Outlook, Feishu, WeCom with honest `partial` coverage notice, Public IR/News)
 * - 4 iconic bilingual scenarios processed through the real 3-stage `processNextJob` pipeline
 *   with complete Vault originals, verbatim citations, and matching P0-7 `judgment_run` records
 * - 1 pending cross-channel WeCom identity suggestion with explainable score breakdown
 * - 1 default notification schedule rule (Asia/Shanghai, 09:00, workdays only, 22:00-08:00 quiet hours)
 */
export async function seedDemoWorkspace(store, { now = new Date() } = {}) {
  if (!store || !store.db) {
    throw new Error('store is required');
  }

  const shanghaiDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const seedTimeMs = Date.parse(`${shanghaiDate}T10:30:00+08:00`);
  const seedIso = new Date(seedTimeMs).toISOString();
  const seedDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(seedTimeMs);
  const minutesBefore = (minutes) => new Date(seedTimeMs - minutes * 60_000).toISOString();

  // 1. Seed organizations (idempotent)
  const upsertOrg = store.db.prepare(
    `INSERT INTO organization (id, name, domains_json, aliases_json)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       domains_json = excluded.domains_json,
       aliases_json = excluded.aliases_json`,
  );
  upsertOrg.run('org_demo_cobalt', 'Cobalt Capital', JSON.stringify(['cobalt.com']), JSON.stringify(['Cobalt']));
  upsertOrg.run('org_demo_neverdia', 'NEVERDIA Corp', JSON.stringify(['neverdia.com']), JSON.stringify(['NEVERDIA']));
  upsertOrg.run(
    'org_demo_chengwan',
    '澄湾家族办公室 (Chengwan FO)',
    JSON.stringify(['chengwanfo.com']),
    JSON.stringify(['澄湾', 'Chengwan']),
  );

  // 2. Seed six sample connections
  const demoConnections = [
    {
      id: 'conn_demo_outlook',
      channel: 'email',
      tenantKey: 'demo-corp',
      displayName: 'Outlook 企业邮箱',
      scope: {
        provider: 'msgraph', folders: ['INBOX'], lookbackDays: 14,
        note: '仅同步收件箱（不含已发送文件夹）', calendar: { enabled: true, timezone: 'Asia/Shanghai' },
      },
      credential: { kind: 'msgraph_oauth', accessToken: 'offline-demo-calendar' },
      status: 'active',
    },
    {
      id: 'conn_demo_feishu',
      channel: 'feishu',
      tenantKey: 'demo-feishu',
      displayName: '飞书项目群',
      scope: { chats: ['Cobalt 结构方案群', 'Atlas 条款对齐群', 'Beacon 尽调群'], lookbackDays: 14 },
      status: 'active',
    },
    {
      id: 'conn_demo_wecom',
      channel: 'wecom',
      tenantKey: 'demo-wecom',
      displayName: '企业微信外部群',
      scope: { rooms: ['外部客户沟通群'], lookbackDays: 7, note: '仅部分会话完成回溯，存在历史覆盖缺口' },
      status: 'active',
    },
    {
      id: 'conn_demo_public',
      channel: 'public',
      tenantKey: 'demo-public',
      displayName: '公开信源与官网公告',
      scope: { feeds: ['NEVERDIA IR', '巨潮资讯', 'Reuters', 'Bloomberg'] },
      status: 'active',
    },
    {
      id: 'conn_demo_gmail',
      channel: 'gmail',
      displayName: 'Gmail 演示邮箱',
      scope: { provider: 'gmail', labelIds: ['INBOX', 'SENT'] },
      credential: { kind: 'gmail_oauth', accessToken: 'offline-demo-gmail' },
    },
    {
      id: 'conn_demo_imap',
      channel: 'email',
      displayName: 'IMAP 演示邮箱',
      scope: { provider: 'imap', folders: ['INBOX', 'Archive'] },
      credential: { kind: 'imap', host: 'mail.example.invalid', user: 'demo', pass: 'offline-demo-imap' },
    },
  ];
  for (const conn of demoConnections) {
    store.upsertConnectionConfig({ ...conn, nowMs: seedTimeMs });
  }

  store.setSyncCursor({ connectionId: 'conn_demo_outlook', scopeKey: 'INBOX', value: {}, nowMs: seedTimeMs });
  store.setSyncCursor({
    connectionId: 'conn_demo_gmail', scopeKey: 'INBOX', value: { historyGap: true },
    coverageStatus: 'partial', nowMs: seedTimeMs,
  });
  store.setSyncCursor({ connectionId: 'conn_demo_imap', scopeKey: 'INBOX', value: {}, nowMs: seedTimeMs });

  // 3. Ingest Scenario 1: Colin Ryan · Project Cobalt (Outlook + Feishu merged via R2 directory email)
  const colinEmailIngest = await store.ingestSources({
    connection: demoConnections[0],
    project: { id: 'proj_demo_cobalt', name: 'Project Cobalt', aliases: ['Cobalt', 'Cobalt 结构方案'] },
    sources: [
      {
        id: 'sv_demo_cobalt_email',
        nativeId: 'demo-cobalt-email-20260527',
        version: 1,
        channel: 'email',
        occurredAt: '2026-05-27T10:15:00+08:00',
        allowedScope: 'default',
        sender: {
          channel: 'email',
          nativeId: 'colin.ryan@cobalt.com',
          displayName: 'Colin Ryan',
          attrs: [
            { type: 'company', rawValue: 'Cobalt Capital', authority: 'observed', source: 'email_signature' },
            { type: 'title', rawValue: 'Managing Director', authority: 'observed', source: 'email_signature' },
          ],
        },
        metadata: { subject: 'Project Cobalt — Structure Analysis & Dilution Matrix' },
        text: COLIN_EMAIL_TEXT,
      },
    ],
    cursor: { scopeKey: 'INBOX', value: 'uidvalidity:20260601:uid:1042', coverageStatus: 'complete' },
    jobDedupeKey: 'demo:judge:cobalt',
    enqueueIfAllDuplicate: false,
    nowMs: seedTimeMs,
  });

  await store.ingestSources({
    connection: demoConnections[1],
    project: { id: 'proj_demo_cobalt', name: 'Project Cobalt', aliases: ['Cobalt', 'Cobalt 结构方案'] },
    sources: [
      {
        id: 'sv_demo_cobalt_feishu',
        nativeId: 'om_demo_cobalt_chat_20260604',
        version: 1,
        channel: 'feishu',
        occurredAt: '2026-06-04T15:20:00+08:00',
        allowedScope: 'default',
        sender: {
          channel: 'feishu',
          tenantKey: 'demo-feishu',
          nativeId: 'ou_demo_colin_ryan',
          displayName: 'Colin Ryan',
          attrs: [
            {
              type: 'email',
              normValue: 'colin.ryan@cobalt.com',
              rawValue: 'colin.ryan@cobalt.com',
              authority: 'authoritative',
              source: 'feishu_directory',
            },
          ],
        },
        metadata: { chatName: 'Cobalt 结构方案群' },
        text: COLIN_FEISHU_TEXT,
      },
    ],
    cursor: { scopeKey: 'project_groups', value: 'ts:1780560000', coverageStatus: 'complete' },
    jobDedupeKey: 'demo:judge:cobalt',
    enqueueIfAllDuplicate: false,
    nowMs: seedTimeMs,
  });

  // 4. Ingest Scenario 2: Colette Lin · Project Atlas (Outlook emails + Feishu internal confirmation)
  const coletteIngest = await store.ingestSources({
    connection: demoConnections[0],
    project: { id: 'proj_demo_atlas', name: 'Project Atlas', aliases: ['Atlas', 'Atlas 可转债'] },
    sources: [
      {
        id: 'sv_demo_atlas_email_1',
        nativeId: 'demo-atlas-email-20260528',
        version: 1,
        channel: 'email',
        occurredAt: '2026-05-28T11:40:00+08:00',
        allowedScope: 'default',
        sender: {
          channel: 'email',
          nativeId: 'colette.lin@neverdia.com',
          displayName: 'Colette Lin',
          attrs: [
            { type: 'company', rawValue: 'NEVERDIA Corp', authority: 'observed', source: 'email_signature' },
            { type: 'title', rawValue: 'VP Finance', authority: 'observed', source: 'email_signature' },
          ],
        },
        metadata: { subject: 'Project Atlas — Revised Term Sheet & Net-Share-Settlement' },
        text: COLETTE_EMAIL_1_TEXT,
      },
      {
        id: 'sv_demo_atlas_email_2',
        nativeId: 'demo-atlas-email-20260605',
        version: 1,
        channel: 'email',
        occurredAt: minutesBefore(25),
        allowedScope: 'default',
        sender: {
          channel: 'email',
          nativeId: 'colette.lin@neverdia.com',
          displayName: 'Colette Lin',
        },
        metadata: { subject: 'Re: Project Atlas — Revised Term Sheet & Net-Share-Settlement' },
        text: COLETTE_EMAIL_2_TEXT,
      },
    ],
    cursor: { scopeKey: 'INBOX', value: 'uidvalidity:20260601:uid:1042', coverageStatus: 'complete' },
    jobDedupeKey: 'demo:judge:atlas',
    enqueueIfAllDuplicate: false,
    nowMs: seedTimeMs,
  });

  await store.ingestSources({
    connection: demoConnections[1],
    project: { id: 'proj_demo_atlas', name: 'Project Atlas', aliases: ['Atlas', 'Atlas 可转债'] },
    sources: [
      {
        id: 'sv_demo_atlas_feishu',
        nativeId: 'om_demo_atlas_chat_20260604',
        version: 1,
        channel: 'feishu',
        occurredAt: '2026-06-04T16:05:00+08:00',
        allowedScope: 'default',
        sender: {
          channel: 'feishu',
          tenantKey: 'demo-feishu',
          nativeId: 'ou_demo_atlas_lead',
          displayName: '项目负责人（Atlas）',
          kind: 'shared',
        },
        metadata: { chatName: 'Atlas 条款对齐群' },
        text: COLETTE_FEISHU_INTERNAL_TEXT,
      },
    ],
    cursor: { scopeKey: 'project_groups', value: 'ts:1780560000', coverageStatus: 'complete' },
    jobDedupeKey: 'demo:judge:atlas',
    enqueueIfAllDuplicate: false,
    nowMs: seedTimeMs,
  });

  // 5. Ingest Scenario 3: Jean Park · Beacon DD (Feishu plan + Outlook DD report with 3 open items)
  const jeanIngest = await store.ingestSources({
    connection: demoConnections[1],
    project: { id: 'proj_demo_beacon', name: 'Project Beacon', aliases: ['Beacon', 'Beacon DD'] },
    sources: [
      {
        id: 'sv_demo_beacon_feishu',
        nativeId: 'om_demo_beacon_chat_20260604',
        version: 1,
        channel: 'feishu',
        occurredAt: '2026-06-04T14:30:00+08:00',
        allowedScope: 'default',
        sender: {
          channel: 'feishu',
          tenantKey: 'demo-feishu',
          nativeId: 'ou_demo_jean_park',
          displayName: 'Jean Park',
          attrs: [
            {
              type: 'email',
              normValue: 'jean.park@chengwanfo.com',
              rawValue: 'jean.park@chengwanfo.com',
              authority: 'authoritative',
              source: 'feishu_directory',
            },
          ],
        },
        metadata: { chatName: 'Beacon 尽调群' },
        text: JEAN_FEISHU_TEXT,
      },
    ],
    cursor: { scopeKey: 'project_groups', value: 'ts:1780560000', coverageStatus: 'complete' },
    jobDedupeKey: 'demo:judge:beacon',
    enqueueIfAllDuplicate: false,
    nowMs: seedTimeMs,
  });

  await store.ingestSources({
    connection: demoConnections[0],
    project: { id: 'proj_demo_beacon', name: 'Project Beacon', aliases: ['Beacon', 'Beacon DD'] },
    sources: [
      {
        id: 'sv_demo_beacon_email',
        nativeId: 'demo-beacon-dd-20260605',
        version: 1,
        channel: 'email',
        occurredAt: minutesBefore(5),
        allowedScope: 'default',
        sender: {
          channel: 'email',
          nativeId: 'jean.park@chengwanfo.com',
          displayName: 'Jean Park',
          attrs: [
            {
              type: 'company',
              rawValue: '澄湾家族办公室 (Chengwan FO)',
              authority: 'observed',
              source: 'email_signature',
            },
          ],
        },
        metadata: { subject: 'Project Beacon — 首轮尽调报告与 3 项待确认事项' },
        mailClue: {
          folder: 'INBOX',
          uidValidity: '20260601',
          uid: 1041,
          messageId: '<beacon-dd-20260605@chengwanfo.com>',
          fromAddress: 'jean.park@chengwanfo.com',
          hasUnparsedAttachments: true,
          attachments: [
            { filename: 'Beacon_DD_Report_v1.pdf', contentType: 'application/pdf', size: 2480192 },
          ],
        },
        text: JEAN_DD_EMAIL_TEXT,
      },
    ],
    cursor: { scopeKey: 'INBOX', value: 'uidvalidity:20260601:uid:1042', coverageStatus: 'complete' },
    jobDedupeKey: 'demo:judge:beacon',
    enqueueIfAllDuplicate: false,
    nowMs: seedTimeMs,
  });

  // 6. Ingest Scenario 4: Maya Chen · NEVERDIA (Maya IR note + official filing + 3 media reprints deduped to 1)
  const mayaIngest = await store.ingestSources({
    connection: demoConnections[0],
    project: { id: 'proj_demo_neverdia', name: 'NEVERDIA 业绩追踪', aliases: ['NEVERDIA'] },
    sources: [
      {
        id: 'sv_demo_neverdia_maya_email',
        nativeId: 'demo-neverdia-maya-20260605',
        version: 1,
        channel: 'email',
        occurredAt: minutesBefore(110),
        allowedScope: 'default',
        sender: {
          channel: 'email',
          nativeId: 'maya.chen@neverdia.com',
          displayName: 'Maya Chen',
          attrs: [
            { type: 'company', rawValue: 'NEVERDIA Corp', authority: 'observed', source: 'email_signature' },
            { type: 'title', rawValue: 'Head of Investor Relations', authority: 'observed', source: 'email_signature' },
          ],
        },
        metadata: { subject: 'NEVERDIA H1 Revenue Guidance Announcement' },
        text: MAYA_EMAIL_TEXT,
      },
    ],
    cursor: { scopeKey: 'INBOX', value: 'uidvalidity:20260601:uid:1042', coverageStatus: 'complete' },
    jobDedupeKey: 'demo:judge:neverdia',
    enqueueIfAllDuplicate: false,
    nowMs: seedTimeMs,
  });

  await store.ingestSources({
    connection: demoConnections[3],
    project: { id: 'proj_demo_neverdia', name: 'NEVERDIA 业绩追踪', aliases: ['NEVERDIA'] },
    sources: [
      {
        id: 'sv_demo_neverdia_filing',
        nativeId: 'neverdia-ir-filing-20260605',
        version: 1,
        channel: 'public',
        occurredAt: minutesBefore(105),
        allowedScope: 'default',
        sender: {
          channel: 'public',
          nativeId: 'feed:neverdia-ir',
          displayName: 'NEVERDIA 官网公告',
          senderType: 'bot',
        },
        metadata: {
          subject: 'NEVERDIA 上半年业绩预告（官方原始公告）',
          externalUrl: 'https://ir.neverdia.example/announcements/2026-h1-guidance',
        },
        text: NEVERDIA_FILING_TEXT,
      },
      {
        id: 'sv_demo_neverdia_cninfo',
        nativeId: 'neverdia-reprint-cninfo-20260605',
        version: 1,
        channel: 'public',
        occurredAt: minutesBefore(93),
        allowedScope: 'default',
        sender: {
          channel: 'public',
          nativeId: 'feed:cninfo',
          displayName: '巨潮资讯',
          senderType: 'bot',
        },
        metadata: { subject: '巨潮资讯转述：NEVERDIA 上半年营收预告', reprintOf: 'sv_demo_neverdia_filing' },
        text: NEVERDIA_CNINFO_TEXT,
      },
      {
        id: 'sv_demo_neverdia_reuters',
        nativeId: 'neverdia-reprint-reuters-20260605',
        version: 1,
        channel: 'public',
        occurredAt: minutesBefore(80),
        allowedScope: 'default',
        sender: {
          channel: 'public',
          nativeId: 'feed:reuters',
          displayName: 'Reuters',
          senderType: 'bot',
        },
        metadata: { subject: 'Reuters Reprint: NEVERDIA H1 Guidance', reprintOf: 'sv_demo_neverdia_filing' },
        text: NEVERDIA_REUTERS_TEXT,
      },
      {
        id: 'sv_demo_neverdia_bloomberg',
        nativeId: 'neverdia-reprint-bloomberg-20260605',
        version: 1,
        channel: 'public',
        occurredAt: minutesBefore(65),
        allowedScope: 'default',
        sender: {
          channel: 'public',
          nativeId: 'feed:bloomberg',
          displayName: 'Bloomberg',
          senderType: 'bot',
        },
        metadata: { subject: 'Bloomberg Reprint: NEVERDIA H1 Guidance', reprintOf: 'sv_demo_neverdia_filing' },
        text: NEVERDIA_BLOOMBERG_TEXT,
      },
    ],
    cursor: { scopeKey: 'ir_and_news_feeds', value: `cursor:${minutesBefore(65)}`, coverageStatus: 'complete' },
    jobDedupeKey: 'demo:judge:neverdia',
    enqueueIfAllDuplicate: false,
    nowMs: seedTimeMs,
  });

  // 7. Attach organizations to projects & set priority/affiliations for rich People/Company grouping
  const setProjOrg = store.db.prepare(`UPDATE project SET organization_id = ? WHERE id = ?`);
  setProjOrg.run('org_demo_cobalt', 'proj_demo_cobalt');
  setProjOrg.run('org_demo_neverdia', 'proj_demo_atlas');
  setProjOrg.run('org_demo_chengwan', 'proj_demo_beacon');
  setProjOrg.run('org_demo_neverdia', 'proj_demo_neverdia');

  const colinPersonId = store.resolvePersonId(colinEmailIngest.sources[0].personId);
  const colettePersonId = store.resolvePersonId(coletteIngest.sources[0].personId);
  const jeanPersonId = store.resolvePersonId(jeanIngest.sources[0].personId);
  const mayaPersonId = store.resolvePersonId(mayaIngest.sources[0].personId);

  store.db.prepare(`UPDATE person SET priority = 'high', tier = 'S', tier_source = 'user' WHERE id = ?`).run(colinPersonId);
  store.db.prepare(`UPDATE person SET priority = 'high', tier = 'A', tier_source = 'user' WHERE id IN (?, ?)`).run(colettePersonId, mayaPersonId);
  store.db.prepare(`UPDATE person SET priority = 'normal', tier = 'B', tier_source = 'user' WHERE id = ?`).run(jeanPersonId);

  const upsertAffiliation = store.db.prepare(
    `INSERT OR IGNORE INTO affiliation (id, person_id, organization_id, title, department, valid_from, valid_to, is_primary, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'system')`,
  );
  upsertAffiliation.run('aff_demo_colin', colinPersonId, 'org_demo_cobalt', 'Managing Director', 'Structured Finance', '2024-01-01', null, 1);
  // Historical stint so Colin & Maya/Colette automatically light up as Alumni (前同事)
  upsertAffiliation.run('aff_demo_colin_prev', colinPersonId, 'org_demo_neverdia', 'VP Corporate Development', 'Strategy', '2021-01-01', '2023-12-31', 0);
  upsertAffiliation.run('aff_demo_colette', colettePersonId, 'org_demo_neverdia', 'VP Finance', 'Finance', '2024-01-01', null, 1);
  upsertAffiliation.run('aff_demo_jean', jeanPersonId, 'org_demo_chengwan', 'Investment Director', 'Healthcare & Tech', '2024-01-01', null, 1);
  upsertAffiliation.run('aff_demo_maya', mayaPersonId, 'org_demo_neverdia', 'Head of Investor Relations', 'Investor Relations', '2024-01-01', null, 1);

  const upsertRelation = store.db.prepare(
    `INSERT OR IGNORE INTO person_relation (id, from_person_id, to_person_id, relation_type, status, source, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'confirmed', 'user', ?, ?, ?)`,
  );
  const relTs = new Date(seedTimeMs).toISOString();
  // Org reporting chain: Colette -> Maya
  upsertRelation.run('prel_demo_colette_maya', colettePersonId, mayaPersonId, 'reports_to', '重大财务与 IR 口径协同汇报', relTs, relTs);
  // Two-hop intro chain: Maya -> Colin -> Jean
  upsertRelation.run('prel_demo_colin_maya', colinPersonId, mayaPersonId, 'introduced_by', '2025 年度投资者峰会引荐', relTs, relTs);
  upsertRelation.run('prel_demo_jean_colin', jeanPersonId, colinPersonId, 'introduced_by', 'Beacon / Cobalt 联合评估引荐', relTs, relTs);

  // 8. Enrich pending scenario jobs with full cross-channel payloads & run real 3-stage processNextJob
  const scenarioPayloads = buildScenarioPayloads({ seedDate });
  const updateJobPayload = store.db.prepare(
    `UPDATE job_queue SET payload_json = ? WHERE dedupe_key = ? AND status = 'pending'`,
  );
  for (const scenario of scenarioPayloads) {
    updateJobPayload.run(JSON.stringify(scenario.payload), scenario.dedupeKey);
  }

  const mockProvider = createProvider('mock');
  let processedJobs = 0;
  for (let i = 0; i < 16; i += 1) {
    const outcome = await processNextJob({
      store,
      provider: mockProvider,
      reviewProvider: mockProvider,
      workerId: 'demo-seed-worker',
      nowMs: seedTimeMs,
    });
    if (!outcome.processed) {
      if (outcome.reason === 'queue_empty') break;
      throw new Error(`Demo seed job failed to process: ${outcome.reason || 'unknown_reason'}`);
    }
    processedJobs += 1;
  }

  // 9. Seed unlinked WeCom external message with honest `partial` coverage + 1 pending identity suggestion
  //    (Seeded after Colin's Cobalt judgment run so Cobalt stays `published` while visitors can test
  //     「确认同一人 / 不是同一人」live in the account workspace.)
  const wecomIngest = await store.ingestSources({
    connection: demoConnections[2],
    project: { id: 'proj_demo_cobalt', name: 'Project Cobalt', aliases: ['Cobalt', 'Cobalt 结构方案'] },
    sources: [
      {
        id: 'sv_demo_wecom_colin_unlinked',
        nativeId: 'wc_demo_cobalt_20260604',
        version: 1,
        channel: 'wecom',
        occurredAt: '2026-06-04T18:15:00+08:00',
        allowedScope: 'default',
        sender: {
          channel: 'wecom',
          tenantKey: 'demo-wecom',
          nativeId: 'wm_ext_colin_ryan',
          displayName: 'Colin R. · Cobalt',
          attrs: [
            { type: 'company', rawValue: 'Cobalt Capital', authority: 'observed', source: 'wecom_external_profile' },
          ],
        },
        metadata: { chatName: '外部客户沟通群' },
        text: COLIN_WECOM_TEXT,
      },
    ],
    cursor: { scopeKey: 'external_chats', value: 'seq:demo-408', coverageStatus: 'partial' },
    jobDedupeKey: 'demo:skip:wecom_suggestion',
    enqueueIfAllDuplicate: false,
    nowMs: seedTimeMs,
  });

  // Mark the unconfirmed external WeCom ingest job as completed/skipped so no dangling pending jobs remain
  store.db
    .prepare(
      `UPDATE job_queue
       SET status = 'completed',
           result_json = ?,
           updated_at = ?
       WHERE dedupe_key = 'demo:skip:wecom_suggestion' AND status = 'pending'`,
    )
    .run(JSON.stringify({ skipped: 'awaiting_identity_confirmation' }), seedTimeMs);

  const wecomIdentityId = wecomIngest.sources[0].senderIdentityId;
  const wecomCandidatePersonId = store.resolvePersonId(wecomIngest.sources[0].personId);
  const existingSuggestion = store.db
    .prepare(
      `SELECT status FROM identity_link WHERE identity_id = ? AND person_id = ?`,
    )
    .get(wecomIdentityId, colinPersonId);

  if (!existingSuggestion) {
    store.suggestIdentityLink({
      identityId: wecomIdentityId,
      personId: colinPersonId,
      method: 'score',
      score: 8.5,
      evidence: {
        candidatePersonId: wecomCandidatePersonId,
        rules: ['R7', 'R8'],
        recallReasons: [
          '英文名与姓氏首字母高度吻合（Colin R. ↔ Colin Ryan）',
          '同属公司 Cobalt Capital，且同日在外部群追问 Project Cobalt 结构分析',
        ],
        breakdown: [
          { rule: 'name_prefix_match', label: '姓名高度匹配', weight: 4.0 },
          { rule: 'company_match', label: '同属公司 Cobalt Capital', weight: 2.5 },
          { rule: 'shared_project_window', label: '共同参与 Project Cobalt（同日追问）', weight: 2.0 },
        ],
      },
    });
  }

  // 10. Seed default notification schedule rule (idempotent via fixed id)
  const notificationRule = upsertNotificationRule(store, {
    id: 'nrule_demo_morning_brief',
    enabled: true,
    recipientOpenId: 'ou_demo_owner_briefdesk',
    timezone: 'Asia/Shanghai',
    dailyBriefTime: '09:00',
    workdaysOnly: true,
    quietHoursStart: '22:00',
    quietHoursEnd: '08:00',
    instantPriorityLevels: ['high'],
    dueSoonMinutes: 120,
    includeOverdue: true,
    dedupeWindowMs: 24 * 60 * 60 * 1000,
  }, { nowMs: seedTimeMs });

  // Seed a digest timeline using the real scheduler and a local mock delivery.
  // When demo:web starts on a weekend, evaluate the workday-only daily brief rule
  // against the most recent Friday 10:30 Shanghai so the demo digest run is always populated.
  const shanghaiWeekday = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    weekday: 'short',
  }).format(seedTimeMs);
  const briefRunSeedTimeMs =
    shanghaiWeekday === 'Sat'
      ? seedTimeMs - 24 * 60 * 60 * 1000
      : shanghaiWeekday === 'Sun'
        ? seedTimeMs - 2 * 24 * 60 * 60 * 1000
        : seedTimeMs;
  const notifier = createFeishuNotifier({
    store,
    approvedOpenIds: [notificationRule.recipientOpenId],
    now: () => briefRunSeedTimeMs,
    sendFeishuMessage: async () => ({ message_id: 'demo_brief_message' }),
  });
  await runNotificationSchedule({
    store, notifier, nowMs: briefRunSeedTimeMs, ruleIds: [notificationRule.id],
  });

  // Exercise the calendar projection with an offline Graph calendarView response.
  await syncMsGraphCalendar({
    store, connectionId: 'conn_demo_outlook', graphBaseUrl: 'https://graph.microsoft.com/v1.0',
    nowMs: seedTimeMs,
    getAccessToken: () => 'offline-demo-calendar',
    async getPage(url) {
      const startOfDay = Date.parse(new URL(url).searchParams.get('startDateTime'));
      return { value: [{
        id: 'demo-cobalt-meeting',
        subject: 'Project Cobalt — Structure Analysis & Dilution Matrix',
        start: { dateTime: new Date(startOfDay + 14 * 3600000).toISOString(), timeZone: 'UTC' },
        end: { dateTime: new Date(startOfDay + 14.5 * 3600000).toISOString(), timeZone: 'UTC' },
        sensitivity: 'normal',
        attendees: [{ emailAddress: { address: 'colin.ryan@cobalt.com' } }],
      }] };
    },
  });

  // 11. Record one baseline mock preflight if none exists yet (idempotent)
  if (!store.getLatestModelPreflight()) {
    store.recordModelPreflight({
      provider: 'mock',
      model: mockProvider.model,
      endpoint: mockProvider.endpoint,
      ok: true,
      latencyMs: 8,
      inputTokens: 160,
      outputTokens: 64,
      estimatedCostUsd: 0,
      nowMs: seedTimeMs,
    });
  }

  const brief = store.queryBrief({ status: 'all' });
  const connections = store.listConnections(seedTimeMs);
  const suggestions = store.listIdentitySuggestions();
  const notificationRules = listNotificationRules(store);

  return {
    seededAt: seedIso,
    processedJobs,
    counts: {
      connections: connections.length,
      workItems: brief.items.length,
      judgmentRuns: store.getStats().counts.judgmentRuns,
      people: store.listPeople().length,
      identitySuggestions: suggestions.length,
      notificationRules: notificationRules.length,
    },
    workItems: brief.items.map((wi) => ({
      id: wi.id,
      publishKey: wi.publish_key,
      status: wi.status,
      title: wi.title,
      personName: wi.person_name,
      projectName: wi.project_name,
    })),
    notificationRule,
  };
}

export async function startDemoWebServer({
  host = DEMO_DEFAULT_HOST,
  port = DEMO_DEFAULT_PORT,
  dataDir = null,
  seedOnly = false,
  logger = false,
  allowNonLoopback = false,
} = {}) {
  const resolvedHost = String(host || DEMO_DEFAULT_HOST).trim() || DEMO_DEFAULT_HOST;
  const parsedPort = Number(port);
  if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
    throw new Error(`Invalid port: ${port} (expected integer 0..65535)`);
  }

  if (!seedOnly && !allowNonLoopback && !isLoopbackHost(resolvedHost)) {
    throw new Error(
      `Refusing to bind unauthenticated demo server to non-loopback host "${resolvedHost}". ` +
        `Use --host 127.0.0.1 (default) or explicitly pass --allow-non-loopback if you understand the risk.`,
    );
  }

  let resolvedDataDir;
  let ephemeral = false;
  if (dataDir) {
    resolvedDataDir = resolve(String(dataDir));
    await mkdir(resolvedDataDir, { recursive: true });
  } else {
    resolvedDataDir = await mkdtemp(join(tmpdir(), 'briefdesk-demo-web-'));
    ephemeral = true;
  }

  const dbPath = join(resolvedDataDir, 'briefdesk.sqlite');
  const vaultDir = join(resolvedDataDir, 'vault');
  const store = createStore({ dbPath, vaultDir });

  let summary;
  try {
    summary = await seedDemoWorkspace(store);
  } catch (error) {
    try {
      store.close();
    } catch {
      // ignore secondary close failure
    }
    if (ephemeral) {
      await rm(resolvedDataDir, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }

  if (seedOnly) {
    store.close();
    return {
      ok: true,
      seedOnly: true,
      host: resolvedHost,
      port: null,
      url: null,
      dataDir: resolvedDataDir,
      dbPath,
      vaultDir,
      ephemeral,
      summary,
      async close() {
        if (ephemeral) {
          await rm(resolvedDataDir, { recursive: true, force: true }).catch(() => {});
        }
      },
    };
  }

  const provider = createProvider('mock');
  const app = buildApp({
    store,
    provider,
    reviewProvider: provider,
    requireAuth: false,
    logger,
    serveUi: true,
    workspaceMode: 'demo',
  });

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try {
      await app.close();
    } finally {
      try {
        store.close();
      } catch {
        // ignore double-close
      }
      if (ephemeral) {
        await rm(resolvedDataDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  try {
    await app.listen({ host: resolvedHost, port: parsedPort });
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }

  const address = app.server.address();
  const boundPort = typeof address === 'object' && address ? address.port : parsedPort;
  const url = `http://${formatHostForUrl(resolvedHost)}:${boundPort}/`;

  return {
    ok: true,
    seedOnly: false,
    app,
    store,
    host: resolvedHost,
    port: boundPort,
    url,
    dataDir: resolvedDataDir,
    dbPath,
    vaultDir,
    ephemeral,
    summary,
    close,
  };
}

export function parseDemoCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    host: DEMO_DEFAULT_HOST,
    port: DEMO_DEFAULT_PORT,
    dataDir: null,
    seedOnly: false,
    allowNonLoopback: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--seed-only') {
      opts.seedOnly = true;
    } else if (arg === '--allow-non-loopback') {
      opts.allowNonLoopback = true;
    } else if (arg === '--port' || arg === '-p') {
      const next = argv[i + 1];
      if (next === undefined) throw new Error('Missing value for --port');
      opts.port = Number(next);
      i += 1;
    } else if (arg.startsWith('--port=')) {
      opts.port = Number(arg.slice('--port='.length));
    } else if (arg === '--host') {
      const next = argv[i + 1];
      if (next === undefined) throw new Error('Missing value for --host');
      opts.host = next;
      i += 1;
    } else if (arg.startsWith('--host=')) {
      opts.host = arg.slice('--host='.length);
    } else if (arg === '--data-dir') {
      const next = argv[i + 1];
      if (next === undefined) throw new Error('Missing value for --data-dir');
      opts.dataDir = next;
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = arg.slice('--data-dir='.length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

function printHelp() {
  console.log(
    [
      'BriefDesk Interactive Web Demo · 一键交互式 Web 演示',
      '',
      'Usage / 用法:',
      '  npm run demo:web [-- --port 3456 --host 127.0.0.1 --data-dir ./demo-data --seed-only]',
      '',
      'Options / 选项:',
      '  --port, -p <n>         HTTP port (default: 3456)',
      '  --host <h>             Bind host (default: 127.0.0.1, loopback-only by default)',
      '  --allow-non-loopback   Explicitly allow binding to non-loopback host',
      '  --data-dir <dir>       Persist demo SQLite + Vault in <dir> (default: auto-cleaned temp dir)',
      '  --seed-only            Seed workspace and exit without starting the HTTP server',
      '  --help, -h             Show this help message',
    ].join('\n'),
  );
}

function formatStartupBanner(result) {
  const modeLabel = result.ephemeral
    ? `${result.dataDir} (ephemeral temp dir · 退出时自动清理)`
    : `${result.dataDir} (persistent · 退出后保留)`;

  return [
    '',
    '┌─────────────────────────────────────────────────────────────────────────┐',
    '│  BriefDesk Interactive Web Demo · 一键交互式 Web 演示已就绪             │',
    '└─────────────────────────────────────────────────────────────────────────┘',
    `  Web Console / 浏览器打开 : ${result.url}`,
    `  Health API  / 健康检查   : ${result.url}api/v1/health`,
    `  Data Dir    / 数据目录   : ${modeLabel}`,
    '',
    '  Pre-seeded Workspace / 已预置演示数据:',
    '    • 4 组经典跨渠道场景 (4 Scenarios with verbatim Vault citations & judgment_run):',
    '        1. Colin Ryan  · Project Cobalt  (Outlook + 飞书合并 · published)',
    '        2. Colette Lin · Project Atlas   (客户期限「本周」vs 系统建议 10:30 · published)',
    '        3. Jean Park   · Project Beacon  (尽调报告 3 项待核查 · pending_verification)',
    '        4. Maya Chen   · NEVERDIA        (1 份官方公告 + 3 家媒体转述去重 · published)',
    '    • 6 个来源连接（Microsoft 365、Gmail、IMAP、飞书、企业微信、公开信源）',
    '    • 1 条待确认跨渠道身份建议 (Colin R. · 企微 ↔ Colin Ryan，可在「头像菜单 → 来源与同步 → 身份」体验)',
    '    • 1 条默认推送规则 (Asia/Shanghai · 09:00 · 仅工作日 · 静默时段 22:00–08:00)',
    '    • 离线 Mock AI 回复草稿生成 (点击任意事项「判断依据 → AI 生成回复草稿」，无需 API Key)',
    '',
    '  Security Reminder / 安全提示:',
    '    Demo mode runs locally with requireAuth=false for zero-friction evaluation.',
    '    生产部署请务必启用 BRIEFDESK_REQUIRE_AUTH=true（配对码 + 可吊销设备会话）。',
    '',
    '  Press Ctrl+C to stop / 按 Ctrl+C 停止演示服务',
    '',
  ].join('\n');
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isExecutedDirectly()) {
  let cliOpts;
  try {
    cliOpts = parseDemoCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`参数错误 / Argument error: ${error instanceof Error ? error.message : String(error)}`);
    printHelp();
    process.exit(1);
  }

  if (cliOpts.help) {
    printHelp();
    process.exit(0);
  }

  startDemoWebServer(cliOpts)
    .then((result) => {
      if (result.seedOnly) {
        console.log(
          [
            'BriefDesk Demo Workspace seeded (--seed-only) / 演示数据预置完成：',
            `  Data Dir   : ${result.dataDir}`,
            `  SQLite DB  : ${result.dbPath}`,
            `  Vault Dir  : ${result.vaultDir}`,
            `  Summary    : ${JSON.stringify(result.summary.counts)}`,
          ].join('\n'),
        );
        return;
      }

      console.log(formatStartupBanner(result));

      let shuttingDown = false;
      const shutdown = async (signal) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`\nBriefDesk Demo 收到 ${signal}，正在清理并退出...`);
        try {
          await result.close();
          process.exit(0);
        } catch (err) {
          console.error('BriefDesk Demo 退出异常:', err);
          process.exit(1);
        }
      };

      process.on('SIGINT', () => {
        void shutdown('SIGINT');
      });
      process.on('SIGTERM', () => {
        void shutdown('SIGTERM');
      });
    })
    .catch((error) => {
      console.error(`BriefDesk Demo 启动失败 / Failed to start: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}
