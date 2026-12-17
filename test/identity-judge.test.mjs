import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStore } from '../src/db/store.mjs';
import {
  computeColdStartContacts,
  normalizeCompany,
  normalizeEmail,
  normalizeName,
  normalizePhone,
  recomputeIdentitySuggestions,
  scoreIdentityPair,
  setPersonSelf,
} from '../src/identity/matcher.mjs';
import { createMockProvider } from '../src/model/provider.mjs';
import { buildApp } from '../src/server/app.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-m4-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('P1 normalizers: email, E.164 phone, CN/EN name + pinyin, and company suffix/public-domain exclusion', () => {
  // Email: Gmail strips dots and +tag; non-Gmail preserves dots and +tag
  assert.equal(normalizeEmail('  C.Olin+cobalt@Gmail.COM  '), 'colin@gmail.com');
  assert.equal(normalizeEmail('colin.ryan+work@googlemail.com'), 'colinryan@gmail.com');
  assert.equal(normalizeEmail('colin.ryan+work@Cobalt.com'), 'colin.ryan+work@cobalt.com');
  assert.equal(normalizeEmail('Colin Ryan <Colin@Cobalt.com>'), 'colin@cobalt.com');

  // Phone: E.164 with +86 default
  assert.equal(normalizePhone('13800138000'), '+8613800138000');
  assert.equal(normalizePhone('138-0013-8000'), '+8613800138000');
  assert.equal(normalizePhone('(+86) 138 0013 8000'), '+8613800138000');
  assert.equal(normalizePhone('0086 13800138000'), '+8613800138000');
  assert.equal(normalizePhone('010-88886666'), '+861088886666');
  assert.equal(normalizePhone('+1 (415) 555-0199'), '+14155550199');

  // Name: honorifics, full-width symbols, CN/EN splitting, pinyin + custom injection
  const mrColin = normalizeName('Ｍｒ．　Colin Ryan');
  assert.equal(mrColin.enName, 'colin ryan');
  assert.equal(mrColin.canonical, 'colin ryan');

  const wangLei = normalizeName('王磊 Leo');
  assert.equal(wangLei.zhName, '王磊');
  assert.equal(wangLei.enName, 'leo');
  assert.ok(wangLei.pinyinKeys.includes('wang lei'));
  assert.ok(wangLei.pinyinKeys.includes('wanglei'));

  const colinBilingual = normalizeName('Colin Ryan｜瑞安');
  assert.equal(colinBilingual.enName, 'colin ryan');
  assert.equal(colinBilingual.zhName, '瑞安');

  const zhangWei = normalizeName('张伟先生');
  assert.equal(zhangWei.zhName, '张伟');
  assert.ok(zhangWei.pinyinKeys.includes('zhang wei'));
  assert.ok(zhangWei.pinyinKeys.includes('wei zhang'));
  assert.ok(zhangWei.pinyinKeys.includes('zhangwei'));

  const wangZong = normalizeName('王总');
  assert.equal(wangZong.surname, '王');

  const customPinyin = normalizeName('喆宇', { pinyinMap: { '喆': 'zhe' } });
  assert.ok(customPinyin.pinyinKeys.includes('zhe yu'));
  assert.ok(customPinyin.pinyinKeys.includes('zheyu'));

  // Company: strip corporate suffixes, exclude public email domains
  assert.equal(normalizeCompany('星辰科技有限公司'), '星辰科技');
  assert.equal(normalizeCompany('星辰股份'), '星辰');
  assert.equal(normalizeCompany('Cobalt Capital Ltd.'), 'cobalt capital');
  assert.equal(normalizeCompany('Cobalt, Inc.'), 'cobalt');
  assert.equal(normalizeCompany('Alpha Corp'), 'alpha');
  assert.equal(normalizeCompany('qq.com'), '');
  assert.equal(normalizeCompany('163.com'), '');
  assert.equal(normalizeCompany('126.com'), '');
  assert.equal(normalizeCompany('gmail.com'), '');
  assert.equal(normalizeCompany('outlook.com'), '');
  assert.equal(normalizeCompany('user@qq.com'), '');
  assert.equal(normalizeCompany('user@163.com'), '');
});

test('Explainable scoring weights & job-change non-overlapping affiliation mitigation', () => {
  const mkProf = (overrides) => ({
    emails: new Set(),
    signatureEmails: new Set(),
    phones: new Set(),
    remarkPhones: new Set(),
    titles: new Set(),
    parsedNames: [],
    emailHint: null,
    recallNameKeys: [],
    surnameKeys: [],
    companyTokens: new Set(),
    domains: new Set(),
    orgIds: new Set(),
    affiliations: [],
    authoritativeTenant: '',
    projectIds: new Set(),
    threadIds: new Set(),
    ...overrides,
  });

  // Non-overlapping affiliations halve company conflict (-3 -> -1.5)
  const profOld = mkProf({
    phones: new Set(['+8613800138000']),
    parsedNames: [normalizeName('张伟')],
    companyTokens: new Set(['旧东家']),
    affiliations: [{ organizationId: 'org_old', validFrom: '2020-01-01', validTo: '2023-12-31' }],
    titles: new Set(['vice president']),
    projectIds: new Set(['proj_1']),
  });
  const profNew = mkProf({
    phones: new Set(['+8613800138000']),
    parsedNames: [normalizeName('Wei Zhang')],
    companyTokens: new Set(['新公司']),
    affiliations: [{ organizationId: 'org_new', validFrom: '2024-03-01', validTo: null }],
    titles: new Set(['vice president']),
    projectIds: new Set(['proj_1']),
  });

  const nonOverlapRes = scoreIdentityPair(profOld, profNew);
  // +8 (phone) +2 (pinyin) -1.5 (non-overlapping conflict) +1 (title) +1.5 (project) = 11
  assert.equal(nonOverlapRes.score, 11);
  assert.ok(nonOverlapRes.breakdown.some((b) => b.signal === 'phone_match' && b.weight === 8));
  assert.ok(nonOverlapRes.breakdown.some((b) => b.signal === 'name_pinyin_or_bilingual' && b.weight === 2));
  assert.ok(nonOverlapRes.breakdown.some((b) => b.signal === 'company_conflict_non_overlapping' && b.weight === -1.5));
  assert.ok(nonOverlapRes.breakdown.some((b) => b.signal === 'title_match' && b.weight === 1));
  assert.ok(nonOverlapRes.breakdown.some((b) => b.signal === 'same_project_or_thread' && b.weight === 1.5));

  // Overlapping conflict applies full -3
  profNew.affiliations = [{ organizationId: 'org_new', validFrom: '2022-06-01', validTo: null }];
  const overlapRes = scoreIdentityPair(profOld, profNew);
  assert.equal(overlapRes.score, 9.5);
  assert.ok(overlapRes.breakdown.some((b) => b.signal === 'company_conflict' && b.weight === -3));
});

test('Acceptance #1 & #2 & §5.4: Colin suggestion queue -> pending_verification guard -> confirm merge -> publish -> split stale & cannot constraint', async () => {
  await withTempDir(async (dir) => {
    const app = buildApp({
      dbPath: join(dir, 'colin-p1.sqlite'),
      vaultDir: join(dir, 'vault'),
    });

    try {
      // 1. Ingest Colin Outlook email & Feishu chat (unlinked initially, matching phone + name + project)
      const ingestEmail = await app.inject({
        method: 'POST',
        url: '/api/v1/ingest',
        payload: {
          connection: { id: 'conn_outlook', channel: 'email', displayName: 'Outlook' },
          project: { id: 'proj_cobalt', name: 'Project Cobalt' },
          sources: [
            {
              id: 'sv_colin_mail',
              nativeId: 'mail-0527',
              channel: 'email',
              occurredAt: '2026-05-27T09:30:00+08:00',
              sender: {
                channel: 'email',
                nativeId: 'Colin@Cobalt.com',
                displayName: 'Colin Ryan',
                attrs: [
                  { type: 'phone', rawValue: '138-0013-8000', authority: 'inferred', source: 'email_signature' },
                  { type: 'company', rawValue: 'Cobalt Capital Ltd.', authority: 'observed', source: 'email_signature' },
                ],
              },
              text: 'Hi Andy，希望比较 Cobalt 结构方案的溢价、票息和下行保护。',
            },
          ],
        },
      });
      assert.equal(ingestEmail.statusCode, 200);
      const emailPersonId = ingestEmail.json().sources[0].personId;
      const emailJobId = ingestEmail.json().job.id;

      const ingestChat = await app.inject({
        method: 'POST',
        url: '/api/v1/ingest',
        payload: {
          connection: { id: 'conn_feishu', channel: 'feishu', tenantKey: 't_ext', scope: { chatId: 'oc_cobalt' } },
          project: { id: 'proj_cobalt', name: 'Project Cobalt' },
          sources: [
            {
              id: 'sv_colin_chat',
              nativeId: 'om_0604',
              channel: 'feishu',
              occurredAt: '2026-06-04T15:10:00+08:00',
              sender: {
                channel: 'feishu',
                tenantKey: 't_ext',
                nativeId: 'ou_colin_feishu',
                displayName: 'Colin',
                attrs: [
                  { type: 'phone', rawValue: '+8613800138000', authority: 'observed', source: 'feishu_card' },
                  { type: 'company', rawValue: 'Cobalt Inc', authority: 'observed', source: 'feishu_card' },
                ],
              },
              metadata: { chatId: 'oc_cobalt' },
              text: 'Any update on the structure analysis?',
            },
          ],
        },
      });
      assert.equal(ingestChat.statusCode, 200);
      const chatPersonId = ingestChat.json().sources[0].personId;
      const chatIdentityId = ingestChat.json().sources[0].senderIdentityId;
      const chatJobId = ingestChat.json().job.id;
      assert.notEqual(emailPersonId, chatPersonId);

      // 2. Run P1 recompute -> generates suggested link (does NOT auto-merge!)
      const recompute = await app.inject({
        method: 'POST',
        url: '/api/v1/identity-suggestions/recompute',
        payload: { weeklyCap: 5 },
      });
      assert.equal(recompute.statusCode, 200);
      const suggestions = recompute.json().suggestions;
      assert.equal(suggestions.length, 1);
      assert.equal(suggestions[0].status, 'suggested');
      assert.equal(suggestions[0].method, 'score');
      // +8 phone + 2 EN subset + 3 company + 1.5 project = 14.5
      assert.equal(suggestions[0].score, 14.5);
      assert.ok(suggestions[0].breakdown.some((b) => b.signal === 'phone_match' && b.weight === 8));
      assert.ok(suggestions[0].breakdown.some((b) => b.signal === 'company_match' && b.weight === 3));
      assert.ok(suggestions[0].breakdown.some((b) => b.signal === 'same_project_or_thread' && b.weight === 1.5));

      // People are still separate before user confirms
      assert.equal(app.store.getStats().counts.people, 2);

      // 3. Process Colin's email job BEFORE identity confirmation -> worker detects unresolved suggested link -> pending_verification + judgment_run!
      const procPending = await app.inject({
        method: 'POST',
        url: '/api/v1/jobs/process-next',
        payload: {},
      });
      assert.equal(procPending.statusCode, 200);
      assert.equal(procPending.json().processed, true);
      assert.equal(procPending.json().jobId, emailJobId);
      assert.equal(procPending.json().workItem.status, 'pending_verification');
      assert.equal(procPending.json().judged.reviewResult.verdict, 'pending_verification');
      assert.ok(
        procPending.json().judged.reviewResult.missingEvidence.some((m) => m.includes('身份')),
      );
      const pendingWorkItemId = procPending.json().workItem.id;

      // Verify judgment_run persisted with full trace & totals
      const runs1 = await app.inject({ method: 'GET', url: `/api/v1/work-items/${pendingWorkItemId}/runs` });
      assert.equal(runs1.statusCode, 200);
      assert.equal(runs1.json().runs.length, 1);
      assert.equal(runs1.json().runs[0].finalStatus, 'pending_verification');
      assert.ok(runs1.json().runs[0].traces.length >= 3);
      assert.ok(runs1.json().runs[0].totals.totalTokens > 0);
      assert.deepEqual(runs1.json().runs[0].allowedSourceIds, ['sv_colin_mail']);

      // Drain remaining pending chat job so queue is clean
      await app.inject({ method: 'POST', url: '/api/v1/jobs/process-next', payload: {} });
      assert.ok(chatJobId);

      // 4. User confirms suggestion (same) -> merges into 1 person & marks earlier item stale
      const targetPersonId = suggestions[0].person_id;
      const candIdentId = suggestions[0].identity_id;
      const confirmRes = await app.inject({
        method: 'POST',
        url: `/api/v1/identity-suggestions/${candIdentId}/decision`,
        headers: { 'idempotency-key': 'confirm-colin-p1' },
        payload: { personId: targetPersonId, decision: 'same' },
      });
      assert.equal(confirmRes.statusCode, 200);
      assert.equal(confirmRes.json().merged, true);
      const mergedPersonId = confirmRes.json().targetPersonId;
      assert.equal(app.store.getStats().counts.people, 1);
      assert.equal(app.store.listIdentitySuggestions().length, 0);

      // Re-enqueue merged cross-channel judgment job -> now confirmed -> published with BOTH evidences!
      app.store.enqueueJob({
        type: 'judge_case',
        dedupeKey: `merged-colin-${Date.now()}`,
        payload: {
          personId: mergedPersonId,
          projectId: 'proj_cobalt',
          publishKey: `wi:${mergedPersonId}:proj_cobalt`,
        },
      });
      const procPublished = await app.inject({
        method: 'POST',
        url: '/api/v1/jobs/process-next',
        payload: {},
      });
      assert.equal(procPublished.statusCode, 200);
      assert.equal(procPublished.json().workItem.status, 'published');
      const publishedId = procPublished.json().workItem.id;

      const detail = await app.inject({ method: 'GET', url: `/api/v1/work-items/${publishedId}` });
      assert.equal(detail.json().item.evidence.length, 2);
      assert.ok(detail.json().item.evidence.some((e) => e.channel === 'email'));
      assert.ok(detail.json().item.evidence.some((e) => e.channel === 'feishu'));

      // Runs endpoint now has persisted run with both evidence versions
      const runs2 = await app.inject({ method: 'GET', url: `/api/v1/work-items/${publishedId}/runs` });
      assert.equal(runs2.statusCode, 200);
      const latestRun = runs2.json().runs[0];
      assert.equal(latestRun.finalStatus, 'published');
      assert.equal(latestRun.evidenceVersions.length, 2);
      assert.deepEqual(latestRun.allowedSourceIds.sort(), ['sv_colin_chat', 'sv_colin_mail']);

      // 5. Acceptance #2: Split Feishu identity -> work item marked stale, cannot constraint blocks future suggestions
      const splitRes = await app.inject({
        method: 'POST',
        url: `/api/v1/people/${mergedPersonId}/split`,
        payload: { identityId: chatIdentityId, reason: '拆分回滚验收' },
      });
      assert.equal(splitRes.statusCode, 200);
      assert.equal(splitRes.json().invalidatedWorkItems, 1);

      const afterSplit = await app.inject({ method: 'GET', url: `/api/v1/work-items/${publishedId}` });
      assert.equal(afterSplit.json().item.status, 'stale');

      // Recompute must NOT suggest merging them again
      const recomputeAfterSplit = await app.inject({
        method: 'POST',
        url: '/api/v1/identity-suggestions/recompute',
        payload: {},
      });
      assert.equal(recomputeAfterSplit.statusCode, 200);
      assert.equal(recomputeAfterSplit.json().suggestions.length, 0);
    } finally {
      await app.close();
    }
  });
});

test('Acceptance #3: Two homonyms interacting in the same group chat or same email receive -6 penalty and never suggest merge', async () => {
  await withTempDir(async (dir) => {
    const app = buildApp({
      dbPath: join(dir, 'homonym.sqlite'),
      vaultDir: join(dir, 'vault'),
    });

    try {
      // Group chat: Two "张伟" replying to each other in the same Feishu group (even with same company & project)
      await app.inject({
        method: 'POST',
        url: '/api/v1/ingest',
        payload: {
          connection: { id: 'conn_feishu_echo', channel: 'feishu', tenantKey: 't_echo', scope: { chatId: 'oc_echo' } },
          project: { id: 'proj_echo', name: 'Project Echo' },
          sources: [
            {
              nativeId: 'om_zw_1',
              channel: 'feishu',
              occurredAt: '2026-06-04T10:00:00+08:00',
              sender: {
                channel: 'feishu',
                tenantKey: 't_echo',
                nativeId: 'ou_zhangwei_1',
                displayName: '张伟',
                attrs: [{ type: 'company', rawValue: '鼎盛资本', authority: 'observed', source: 'feishu' }],
              },
              metadata: { chatId: 'oc_echo' },
              text: '我们买方团队建议 6 个月锁定期。',
            },
            {
              nativeId: 'om_zw_2',
              channel: 'feishu',
              occurredAt: '2026-06-04T10:05:00+08:00',
              sender: {
                channel: 'feishu',
                tenantKey: 't_echo',
                nativeId: 'ou_zhangwei_2',
                displayName: '张伟',
                attrs: [{ type: 'company', rawValue: '鼎盛资本', authority: 'observed', source: 'feishu' }],
              },
              metadata: { chatId: 'oc_echo', parentId: 'om_zw_1' },
              text: '@张伟 收到，我们法务这边也同意按 12 个月锁定期推进。',
            },
          ],
        },
      });

      // Same email co-participants: two "李敏" on the same email (From & Cc)
      await app.inject({
        method: 'POST',
        url: '/api/v1/ingest',
        payload: {
          connection: { id: 'conn_mail_echo', channel: 'email' },
          project: { id: 'proj_echo', name: 'Project Echo' },
          sources: [
            {
              nativeId: 'mail-limin-1',
              channel: 'email',
              occurredAt: '2026-06-04T11:00:00+08:00',
              sender: { channel: 'email', nativeId: 'limin.a@partner.com', displayName: '李敏' },
              metadata: {
                from: [{ name: '李敏', address: 'limin.a@partner.com' }],
                cc: [{ name: '李敏', address: 'limin.b@partner.com' }],
              },
              text: '请查收协议草案。',
            },
            {
              nativeId: 'mail-limin-2',
              channel: 'email',
              occurredAt: '2026-06-04T11:05:00+08:00',
              sender: { channel: 'email', nativeId: 'limin.b@partner.com', displayName: '李敏' },
              metadata: {
                from: [{ name: '李敏', address: 'limin.b@partner.com' }],
                to: [{ name: '李敏', address: 'limin.a@partner.com' }],
              },
              text: '收到，已阅。',
            },
          ],
        },
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/identity-suggestions/recompute',
        payload: {},
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().suggestions.length, 0);
      assert.ok(res.json().evaluatedPairs >= 2);
      assert.equal(app.store.listIdentitySuggestions().length, 0);
    } finally {
      await app.close();
    }
  });
});

test('Acceptance #4 & #5: Exclusions (shared, bot, R4 delegate) and idempotent recompute / decisions', async () => {
  await withTempDir(async (dir) => {
    const app = buildApp({
      dbPath: join(dir, 'exclusions.sqlite'),
      vaultDir: join(dir, 'vault'),
    });

    try {
      // Seed Maya, shared ir@neverdia.com, noreply bot, Feishu app bot, and R4 delegated email
      await app.inject({
        method: 'POST',
        url: '/api/v1/ingest',
        payload: {
          connection: { id: 'conn_neverdia', channel: 'email' },
          project: { id: 'proj_neverdia', name: 'NEVERDIA' },
          sources: [
            {
              nativeId: 'mail-maya',
              channel: 'email',
              occurredAt: '2026-06-05T08:00:00+08:00',
              sender: {
                channel: 'email',
                nativeId: 'maya@neverdia.com',
                displayName: 'Maya Chen',
                attrs: [{ type: 'phone', rawValue: '13900139000', source: 'email_signature' }],
              },
              text: 'Please review the Q2 guidance.',
            },
            {
              nativeId: 'mail-ir',
              channel: 'email',
              occurredAt: '2026-06-05T08:05:00+08:00',
              sender: {
                channel: 'email',
                nativeId: 'ir@neverdia.com',
                displayName: 'Maya Chen (IR)',
                attrs: [{ type: 'phone', rawValue: '13900139000', source: 'email_signature' }],
              },
              text: 'NEVERDIA IR release.',
            },
            {
              nativeId: 'mail-bot',
              channel: 'email',
              occurredAt: '2026-06-05T08:10:00+08:00',
              sender: {
                channel: 'email',
                nativeId: 'noreply@neverdia.com',
                displayName: 'Maya Chen',
                attrs: [{ type: 'phone', rawValue: '13900139000', source: 'email_signature' }],
              },
              text: 'Automated notice.',
            },
            {
              nativeId: 'mail-r4-delegate',
              channel: 'email',
              occurredAt: '2026-06-05T09:00:00+08:00',
              sender: {
                channel: 'email',
                nativeId: 'boss@cobalt.com',
                displayName: 'Colin Ryan',
                attrs: [{ type: 'phone', rawValue: '13811112222', source: 'email_signature' }],
              },
              delegate: {
                channel: 'email',
                nativeId: 'secretary@cobalt.com',
                displayName: 'Colin Ryan',
                attrs: [{ type: 'phone', rawValue: '13811112222', source: 'email_signature' }],
              },
              text: 'Sent on behalf of Colin.',
            },
          ],
        },
      });

      // Also ingest Feishu app bot with Maya's phone & name
      await app.inject({
        method: 'POST',
        url: '/api/v1/ingest',
        payload: {
          connection: { id: 'conn_feishu_nd', channel: 'feishu' },
          project: { id: 'proj_neverdia', name: 'NEVERDIA' },
          sources: [
            {
              nativeId: 'om_app_bot',
              channel: 'feishu',
              occurredAt: '2026-06-05T08:15:00+08:00',
              sender: {
                channel: 'feishu',
                nativeId: 'cli_bot_001',
                displayName: 'Maya Chen',
                senderType: 'app',
                attrs: [{ type: 'phone', rawValue: '13900139000', source: 'app' }],
              },
              text: 'Bot reminder.',
            },
            // Legitimate Maya Feishu account matching via signature email +7 + phone +8
            {
              nativeId: 'om_maya_feishu',
              channel: 'feishu',
              occurredAt: '2026-06-05T08:20:00+08:00',
              sender: {
                channel: 'feishu',
                nativeId: 'ou_maya_fs',
                displayName: 'Maya',
                attrs: [
                  { type: 'email', rawValue: 'maya@neverdia.com', authority: 'inferred', source: 'email_signature' },
                ],
              },
              text: 'Did you see our IR announcement?',
            },
          ],
        },
      });

      // Run recompute twice -> idempotent, ONLY Maya <-> ou_maya_fs suggested (no shared, no bot, no R4 delegate)
      const r1 = await app.inject({ method: 'POST', url: '/api/v1/identity-suggestions/recompute', payload: {} });
      const r2 = await app.inject({ method: 'POST', url: '/api/v1/identity-suggestions/recompute', payload: {} });
      assert.equal(r1.statusCode, 200);
      assert.equal(r2.statusCode, 200);
      assert.equal(r1.json().suggestions.length, 1);
      assert.equal(r2.json().suggestions.length, 1);
      assert.equal(r2.json().createdCount, 0);

      const sug = r1.json().suggestions[0];
      assert.equal(sug.native_id, 'ou_maya_fs');
      assert.ok(sug.breakdown.some((b) => b.signal === 'signature_or_email_match' && b.weight === 7));

      // Idempotent decision replay
      const d1 = await app.inject({
        method: 'POST',
        url: `/api/v1/identity-suggestions/${sug.identity_id}/decision`,
        headers: { 'idempotency-key': 'maya-same-1' },
        payload: { personId: sug.person_id, decision: 'same' },
      });
      const d2 = await app.inject({
        method: 'POST',
        url: `/api/v1/identity-suggestions/${sug.identity_id}/decision`,
        headers: { 'idempotency-key': 'maya-same-1' },
        payload: { personId: sug.person_id, decision: 'same' },
      });
      assert.equal(d1.statusCode, 200);
      assert.equal(d2.statusCode, 200);
      assert.equal(d2.json().idempotentReplay, true);
    } finally {
      await app.close();
    }
  });
});

test('Weekly cap, impact priority ranking, cold-start 90d contacts, setPersonSelf & GET /api/v1/people', async () => {
  await withTempDir(async (dir) => {
    const app = buildApp({
      dbPath: join(dir, 'coldstart.sqlite'),
      vaultDir: join(dir, 'vault'),
    });

    try {
      const nowMs = Date.parse('2026-06-15T12:00:00.000Z');
      const recentIso = new Date(nowMs - 5 * 86_400_000).toISOString();
      const staleIso = new Date(nowMs - 150 * 86_400_000).toISOString();

      // Self person
      const selfIngest = await app.store.ingestSources({
        connection: { id: 'conn_self', channel: 'email' },
        sources: [{
          nativeId: 'self-1',
          channel: 'email',
          occurredAt: recentIso,
          sender: { channel: 'email', nativeId: 'andy@briefdesk.local', displayName: 'Andy' },
          text: 'My outbound note.',
        }],
        nowMs,
      });
      const selfPersonId = selfIngest.sources[0].personId;
      const selfRes = await app.inject({
        method: 'POST',
        url: `/api/v1/people/${selfPersonId}/self`,
        payload: { isSelf: true },
      });
      assert.equal(selfRes.statusCode, 200);
      assert.equal(selfRes.json().isSelf, true);

      // 7 distinct candidate pairs so we can verify weeklyCap = 5 and priority ordering
      const personIds = [];
      for (let idx = 1; idx <= 7; idx += 1) {
        const phone = `+861380000000${idx}`;
        const mailRes = await app.store.ingestSources({
          connection: { id: `conn_mail_${idx}`, channel: 'email' },
          project: { id: `proj_${idx}`, name: `Project ${idx}` },
          sources: [{
            nativeId: `m_${idx}`,
            channel: 'email',
            occurredAt: recentIso,
            sender: {
              channel: 'email',
              nativeId: `contact${idx}@corp${idx}.com`,
              displayName: `联系人${idx}`,
              attrs: [{ type: 'phone', rawValue: phone, source: 'email_signature' }],
            },
            text: `Hello from contact ${idx}`,
          }],
          nowMs,
        });
        await app.store.ingestSources({
          connection: { id: `conn_fs_${idx}`, channel: 'feishu' },
          project: { id: `proj_${idx}`, name: `Project ${idx}` },
          sources: [{
            nativeId: `f_${idx}`,
            channel: 'feishu',
            occurredAt: recentIso,
            sender: {
              channel: 'feishu',
              nativeId: `ou_contact_${idx}`,
              displayName: `联系人${idx}`,
              attrs: [{ type: 'phone', rawValue: phone, source: 'feishu' }],
            },
            text: `Feishu ping ${idx}`,
          }],
          nowMs,
        });
        personIds.push(mailRes.sources[0].personId);
      }

      // Mark contact #7 as high-priority key contact and give contact #6 an open work_item
      app.store.db.prepare(`UPDATE person SET priority = 'high' WHERE id = ?`).run(personIds[6]);
      app.store.upsertWorkItem({
        publishKey: 'wi:open-6',
        personId: personIds[5],
        projectId: 'proj_6',
        status: 'published',
        title: 'Open Work Item #6',
        summary: 'Summary',
        candidate: { title: 'Open Work Item #6', citations: [] },
      });

      // Add a 150-day-old stale contact that should be excluded from 90-day cold-start list
      await app.store.ingestSources({
        connection: { id: 'conn_old', channel: 'email' },
        sources: [{
          nativeId: 'old-1',
          channel: 'email',
          occurredAt: staleIso,
          sender: { channel: 'email', nativeId: 'ancient@old.com', displayName: '旧联系人' },
          text: 'Old email 150 days ago.',
        }],
        nowMs,
      });

      // Recompute with weeklyCap = 5
      const recompute = recomputeIdentitySuggestions(app.store, { weeklyCap: 5, nowMs });
      assert.equal(recompute.qualifiedPairs, 7);
      assert.equal(recompute.createdCount, 5);
      assert.equal(recompute.suggestions.length, 5);
      // Priority contact (#7) must be #1, open work item contact (#6) must be #2!
      assert.equal(recompute.suggestions[0].person_id, personIds[6]);
      assert.equal(recompute.suggestions[1].person_id, personIds[5]);

      // Cold-start contacts (90d window) excludes self and 150d stale contact
      const coldStart = computeColdStartContacts(app.store, { days: 90, limit: 20, nowMs });
      assert.ok(!coldStart.some((c) => c.personId === selfPersonId));
      assert.ok(!coldStart.some((c) => c.displayName === '旧联系人'));
      assert.equal(coldStart[0].personId, personIds[6]);

      // Helper setPersonSelf works via matcher export too
      const clearSelf = setPersonSelf(app.store, selfPersonId, false);
      assert.equal(clearSelf.isSelf, false);
      setPersonSelf(app.store, selfPersonId, true);

      // GET /api/v1/people returns enriched stats
      const peopleRes = await app.inject({ method: 'GET', url: '/api/v1/people' });
      assert.equal(peopleRes.statusCode, 200);
      const people = peopleRes.json().people;
      const selfEntry = people.find((p) => p.id === selfPersonId);
      assert.equal(selfEntry.isSelf, true);
      const p6 = people.find((p) => p.id === personIds[5]);
      assert.equal(p6.openWorkItemCount, 1);
      assert.equal(p6.projects[0].id, 'proj_6');
      assert.equal(p6.recentWorkItems.length, 1);
    } finally {
      await app.close();
    }
  });
});

test('§5.4 Deterministic replay via POST /api/v1/work-items/:id/replay (zero model calls) on permission narrowing, retraction & version update', async () => {
  await withTempDir(async (dir) => {
    let modelCalls = 0;
    const baseMock = createMockProvider();
    const countingProvider = {
      ...baseMock,
      async generate(params) {
        modelCalls += 1;
        return baseMock.generate(params);
      },
    };

    const app = buildApp({
      dbPath: join(dir, 'replay.sqlite'),
      vaultDir: join(dir, 'vault'),
      provider: countingProvider,
      reviewProvider: countingProvider,
    });

    try {
      // Seed Colin dual-source merged person & publish work item
      const ing1 = await app.inject({
        method: 'POST',
        url: '/api/v1/ingest',
        payload: {
          connection: { id: 'conn_mail', channel: 'email' },
          project: { id: 'proj_cobalt', name: 'Project Cobalt' },
          sources: [{
            id: 'sv_rep_mail',
            nativeId: 'mail-rep-1',
            channel: 'email',
            occurredAt: '2026-06-01T09:00:00+08:00',
            sender: { channel: 'email', nativeId: 'colin@cobalt.com', displayName: 'Colin Ryan' },
            text: '请本周提交 Project Cobalt 结构对照表。',
          }],
        },
      });
      const ing2 = await app.inject({
        method: 'POST',
        url: '/api/v1/ingest',
        payload: {
          connection: { id: 'conn_fs', channel: 'feishu' },
          project: { id: 'proj_cobalt', name: 'Project Cobalt' },
          sources: [{
            id: 'sv_rep_chat',
            nativeId: 'chat-rep-1',
            channel: 'feishu',
            occurredAt: '2026-06-04T15:00:00+08:00',
            sender: { channel: 'feishu', nativeId: 'ou_colin', displayName: 'Colin' },
            text: 'Any update on the structure analysis?',
          }],
        },
      });
      const p1 = ing1.json().sources[0].personId;
      const p2 = ing2.json().sources[0].personId;
      await app.inject({
        method: 'POST',
        url: `/api/v1/people/${p1}/merge`,
        payload: { sourcePersonId: p2 },
      });

      // Drain initial jobs and run unified cross-channel job
      await app.inject({ method: 'POST', url: '/api/v1/jobs/process-next', payload: {} });
      await app.inject({ method: 'POST', url: '/api/v1/jobs/process-next', payload: {} });
      app.store.enqueueJob({
        type: 'judge_case',
        dedupeKey: 'replay-test-unified',
        payload: { personId: p1, projectId: 'proj_cobalt', publishKey: 'wi:replay-cobalt' },
      });
      const proc = await app.inject({ method: 'POST', url: '/api/v1/jobs/process-next', payload: {} });
      assert.equal(proc.json().workItem.status, 'published');
      const wiId = proc.json().workItem.id;

      const callsAfterPublish = modelCalls;
      assert.ok(callsAfterPublish > 0);

      // 1. Dry-run permission narrowing (apply: false) -> reports pending_verification without mutating DB
      const dryReplay = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wiId}/replay`,
        payload: { allowedSourceIds: ['sv_rep_mail'], apply: false },
      });
      assert.equal(dryReplay.statusCode, 200);
      assert.equal(dryReplay.json().replayedStatus, 'pending_verification');
      assert.equal(dryReplay.json().applied, false);
      assert.equal(dryReplay.json().permissionsNarrowed, true);
      assert.deepEqual(dryReplay.json().removedSourceIds, ['sv_rep_chat']);
      assert.equal(dryReplay.json().programCheck.hasUnauthorized, true);
      assert.equal(modelCalls, callsAfterPublish); // Zero model calls!

      const stillPublished = await app.inject({ method: 'GET', url: `/api/v1/work-items/${wiId}` });
      assert.equal(stillPublished.json().item.status, 'published');

      // 2. Apply permission narrowing -> downgrades published card to pending_verification
      const applyNarrow = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wiId}/replay`,
        payload: { allowedSourceIds: ['sv_rep_mail'], apply: true },
      });
      assert.equal(applyNarrow.statusCode, 200);
      assert.equal(applyNarrow.json().applied, true);
      assert.equal(applyNarrow.json().replayedStatus, 'pending_verification');
      assert.equal(modelCalls, callsAfterPublish);

      const downgraded = await app.inject({ method: 'GET', url: `/api/v1/work-items/${wiId}` });
      assert.equal(downgraded.json().item.status, 'pending_verification');

      // 3. Re-publish, then retract source -> replay intercepts & sets pending_verification
      app.store.db.prepare(`UPDATE work_item SET status = 'published' WHERE id = ?`).run(wiId);
      app.store.retractSource({ connectionId: 'conn_fs', nativeId: 'chat-rep-1' });
      const retractReplay = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wiId}/replay`,
        payload: {},
      });
      assert.equal(retractReplay.statusCode, 200);
      assert.equal(retractReplay.json().replayedStatus, 'pending_verification');
      assert.equal(retractReplay.json().programCheck.hasStaleVersion, true);
      assert.ok(retractReplay.json().diffs.some((d) => d.code === 'retracted_source'));
      assert.equal(modelCalls, callsAfterPublish);

      const afterRetract = await app.inject({ method: 'GET', url: `/api/v1/work-items/${wiId}` });
      assert.equal(afterRetract.json().item.status, 'pending_verification');

      // 4. Unretract and ingest v2 update of mail source -> replay catches stale_version -> pending_verification
      app.store.db.prepare(`UPDATE source_version SET retracted = 0 WHERE id = 'sv_rep_chat'`).run();
      app.store.db.prepare(`UPDATE work_item SET status = 'published' WHERE id = ?`).run(wiId);
      await app.store.ingestSources({
        connection: { id: 'conn_mail', channel: 'email' },
        project: { id: 'proj_cobalt', name: 'Project Cobalt' },
        sources: [{
          nativeId: 'mail-rep-1',
          channel: 'email',
          occurredAt: '2026-06-05T10:00:00+08:00',
          sender: { channel: 'email', nativeId: 'colin@cobalt.com', displayName: 'Colin Ryan' },
          text: '更正：Project Cobalt 结构对照表延后至下周提交。',
        }],
      });
      const versionReplay = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wiId}/replay`,
        payload: {},
      });
      assert.equal(versionReplay.statusCode, 200);
      assert.equal(versionReplay.json().replayedStatus, 'pending_verification');
      assert.ok(versionReplay.json().diffs.some((d) => d.code === 'stale_version'));
      assert.equal(modelCalls, callsAfterPublish);

      const afterVersion = await app.inject({ method: 'GET', url: `/api/v1/work-items/${wiId}` });
      assert.equal(afterVersion.json().item.status, 'pending_verification');

      // 5. Identity ambiguity on replay: if a new suggested identity link is attached to person, replay flags identity_ambiguity
      app.store.db.prepare(`DELETE FROM source_version WHERE connection_id = 'conn_mail' AND version > 1`).run();
      app.store.db.prepare(`UPDATE work_item SET status = 'published' WHERE id = ?`).run(wiId);
      const wecomIng = await app.store.ingestSources({
        connection: { id: 'conn_wecom_rep', channel: 'wecom' },
        sources: [{
          nativeId: 'wc-rep-1',
          channel: 'wecom',
          occurredAt: '2026-06-05T11:00:00+08:00',
          sender: { channel: 'wecom', nativeId: 'wm_colin_alt', displayName: 'Colin Ryan' },
          text: 'WeCom ping.',
        }],
      });
      app.store.suggestIdentityLink({
        identityId: wecomIng.sources[0].senderIdentityId,
        personId: p1,
        method: 'score',
        score: 9.0,
        evidence: { note: 'ambiguous' },
      });
      const idReplay = await app.inject({
        method: 'POST',
        url: `/api/v1/work-items/${wiId}/replay`,
        payload: {},
      });
      assert.equal(idReplay.statusCode, 200);
      assert.equal(idReplay.json().replayedStatus, 'pending_verification');
      assert.equal(idReplay.json().identityCheck.confirmed, false);
      assert.ok(idReplay.json().diffs.some((d) => d.code === 'identity_ambiguity'));
      assert.equal(modelCalls, callsAfterPublish);
    } finally {
      await app.close();
    }
  });
});

test('source_identity_context avoids vault reads during identity scoring and co-participant detection', async () => {
  await withTempDir(async (dir) => {
    const store = createStore({ dbPath: join(dir, 'db.sqlite'), vaultDir: join(dir, 'vault') });
    try {
      await store.ingestSources({
        connection: { id: 'conn_mail_ctx', channel: 'email' },
        sources: [
          {
            nativeId: 'mail-ctx-1',
            channel: 'email',
            occurredAt: '2026-06-01T10:00:00Z',
            sender: { channel: 'email', nativeId: 'wei1@acme.com', displayName: '张伟' },
            text: 'Hi Zhang Wei, please review the deck.',
            metadata: {
              messageId: '<msg-1@acme.com>',
              from: [{ address: 'wei1@acme.com' }],
              to: [{ address: 'wei2@acme.com' }],
            },
          },
          {
            nativeId: 'mail-ctx-2',
            channel: 'email',
            occurredAt: '2026-06-01T10:05:00Z',
            sender: { channel: 'email', nativeId: 'wei2@acme.com', displayName: '张伟' },
            text: 'Sure, reviewing now.',
            metadata: {
              messageId: '<msg-2@acme.com>',
              inReplyTo: '<msg-1@acme.com>',
              from: [{ address: 'wei2@acme.com' }],
              to: [{ address: 'wei1@acme.com' }],
            },
          },
        ],
      });

      const ctxCount = store.db.prepare(`SELECT COUNT(*) AS c FROM source_identity_context`).get().c;
      assert.equal(ctxCount, 2);

      // Remove the entire vault directory so any fallback readFileSync would fail to see metadata
      await rm(join(dir, 'vault'), { recursive: true, force: true });

      const res = recomputeIdentitySuggestions(store, { minScore: 4 });
      // Even though both have identical names and same domain, co-participant -6 penalty from
      // source_identity_context must suppress any merge suggestion without reading vault files
      assert.equal(res.suggestions.length, 0);
    } finally {
      store.close();
    }
  });
});
