import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStore } from '../src/db/store.mjs';
import {
  DEFAULT_SIGNAL_WEIGHTS,
  normalizeName,
  recomputeIdentitySuggestions,
  scoreIdentityPair,
} from '../src/identity/matcher.mjs';
import {
  calibrateScoringWeights,
  detectContentContinuitySignals,
  evaluateAutoMergeEligibility,
  evaluateMidZonePairWithModel,
  extractEmailSignatureAttributes,
  recomputeIdentitySuggestionsWithP2,
} from '../src/identity/p2-assist.mjs';
import { createMockProvider } from '../src/model/provider.mjs';

async function withTempStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-p2-'));
  const store = createStore({
    dbPath: join(dir, 'p2.sqlite'),
    vaultDir: join(dir, 'vault'),
  });
  try {
    return await fn(store, dir);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('P2-1: Bilingual CN/EN email signature extraction, exact offsets, reply-chain exclusion, outbound boundary & inferred persistence', async () => {
  await withTempStore(async (store) => {
    const ingest = await store.ingestSources({
      connection: { id: 'conn_mail', channel: 'email' },
      project: { id: 'proj_xingchen', name: 'Xingchen' },
      sources: [
        {
          id: 'sv_sig_1',
          nativeId: 'mail-sig-1',
          channel: 'email',
          occurredAt: '2026-06-01T10:00:00+08:00',
          sender: {
            channel: 'email',
            nativeId: 'leo.wang@xingchen.com',
            displayName: '王磊',
            attrs: [
              // Authoritative title from corporate directory — MUST NOT be overwritten!
              {
                type: 'title',
                rawValue: '高级投资总监',
                authority: 'authoritative',
                source: 'corp_directory',
              },
            ],
          },
          text: [
            'Hi Andy,',
            '请查收本周项目更新材料。',
            '',
            'Best regards,',
            '王磊 | Leo Wang',
            '投资总监 | 星辰科技有限公司',
            'Mobile: +86 138-0013-8000',
            'Email: leo.wang@xingchen.com',
            '',
            'On May 30, 2026, Someone <quoted@other.com> wrote:',
            '> Mobile: +86 139-9999-8888',
            '> Email: quoted@other.com',
          ].join('\n'),
        },
      ],
    });

    const identityId = ingest.sources[0].senderIdentityId;
    const bodyText = [
      'Hi Andy,',
      '请查收本周项目更新材料。',
      '',
      'Best regards,',
      '王磊 | Leo Wang',
      '投资总监 | 星辰科技有限公司',
      'Mobile: +86 138-0013-8000',
      'Email: leo.wang@xingchen.com',
      '',
      'On May 30, 2026, Someone <quoted@other.com> wrote:',
      '> Mobile: +86 139-9999-8888',
      '> Email: quoted@other.com',
    ].join('\n');

    // 1. Outbound boundary: unapproved source MUST NOT call external provider.generate
    let unapprovedCalls = 0;
    const spyProvider = {
      name: 'anthropic',
      model: 'deepseek-flash',
      async generate() {
        unapprovedCalls += 1;
        throw new Error('should_not_be_called');
      },
    };

    const blockedRes = await extractEmailSignatureAttributes({
      body: bodyText,
      sourceId: 'sv_sig_1',
      approvedSourceIds: ['sv_other_approved'],
      provider: spyProvider,
      store,
      identityId,
      persist: false,
    });
    assert.equal(unapprovedCalls, 0);
    assert.equal(blockedRes.outboundApproved, false);
    assert.equal(blockedRes.usedModel, false);
    assert.equal(blockedRes.outboundBlockedReason, 'source_not_approved_for_outbound');
    // Local deterministic regex fallback still extracts real signature fields & excludes quoted reply chain
    assert.ok(blockedRes.attributes.some((a) => a.type === 'phone' && a.normValue === '+8613800138000'));
    assert.ok(!blockedRes.attributes.some((a) => a.normValue === '+8613999998888'));
    assert.ok(!blockedRes.attributes.some((a) => a.normValue === 'quoted@other.com'));

    // 2. Approved source with mock provider (handled deterministically inside p2-assist.mjs) + DB persistence
    const mockProvider = createMockProvider();
    const res = await extractEmailSignatureAttributes({
      body: bodyText,
      sourceId: 'sv_sig_1',
      approvedSourceIds: ['sv_sig_1'],
      provider: mockProvider,
      store,
      identityId,
      persist: true,
    });

    assert.equal(res.outboundApproved, true);
    assert.equal(res.usedModel, true);
    assert.equal(res.thinking, false);

    const byType = new Map(res.attributes.map((a) => [a.type, a]));
    assert.equal(byType.get('name')?.rawValue, '王磊');
    assert.equal(byType.get('en_name')?.rawValue, 'Leo Wang');
    assert.equal(byType.get('title')?.rawValue, '投资总监');
    assert.equal(byType.get('company')?.normValue, '星辰科技');
    assert.equal(byType.get('phone')?.normValue, '+8613800138000');
    assert.equal(byType.get('email')?.normValue, 'leo.wang@xingchen.com');

    // Every verified attribute must carry exact offsets into both signatureText and bodyText
    for (const attr of res.attributes) {
      assert.equal(
        res.signatureBlock.signatureText.slice(attr.startOffset, attr.endOffset),
        attr.quote,
      );
      assert.equal(
        bodyText.slice(attr.bodyStartOffset, attr.bodyEndOffset),
        attr.quote,
      );
      assert.equal(attr.authority, 'inferred');
      assert.equal(attr.source, 'email_signature');
    }

    // Authoritative `title` MUST NOT be overwritten or shadowed by inferred email_signature title
    assert.ok(res.skippedAuthoritative.some((s) => s.type === 'title'));
    const dbAttrs = store.db
      .prepare(`SELECT type, norm_value, raw_value, authority, source FROM identity_attr WHERE identity_id = ?`)
      .all(identityId);

    const titleRows = dbAttrs.filter((r) => r.type === 'title');
    assert.equal(titleRows.length, 1);
    assert.equal(titleRows[0].authority, 'authoritative');
    assert.equal(titleRows[0].raw_value, '高级投资总监');

    const phoneRow = dbAttrs.find((r) => r.type === 'phone');
    assert.equal(phoneRow.norm_value, '+8613800138000');
    assert.equal(phoneRow.authority, 'inferred');
    assert.equal(phoneRow.source, 'email_signature');
  });
});

test('P2-1b: Anti-hallucination guard rejects fabricated phone, email & title from model output', async () => {
  const body = [
    'Hi team, please review.',
    '',
    '--',
    'Colin Ryan | 科林·瑞安',
    'Managing Director, Cobalt Capital Ltd.',
    'Tel: (+86) 138 0013 8000',
    'E-mail: colin@cobalt.com',
  ].join('\n');

  let receivedThinking = null;
  let receivedStage = null;
  const hallucinatingProvider = {
    name: 'anthropic',
    model: 'deepseek-flash',
    async generate({ stage, thinking }) {
      receivedStage = stage;
      receivedThinking = thinking;
      const payload = {
        fields: [
          { type: 'en_name', value: 'Colin Ryan', quote: 'Colin Ryan' },
          { type: 'phone', value: '+8613800138000', quote: '(+86) 138 0013 8000' },
          // Fabricated phone not in signature!
          { type: 'phone', value: '+8613999999999', quote: '+86 139-9999-9999' },
          // Fabricated email not in signature!
          { type: 'email', value: 'ceo-fake@cobalt.com', quote: 'ceo-fake@cobalt.com' },
          // Fabricated title not in signature!
          { type: 'title', value: 'Chief Imaginary Officer', quote: 'Chief Imaginary Officer' },
          // Real email
          { type: 'email', value: 'colin@cobalt.com', quote: 'colin@cobalt.com' },
        ],
      };
      return { rawText: JSON.stringify(payload), jsonText: JSON.stringify(payload), model: 'deepseek-flash' };
    },
  };

  await withTempStore(async (store) => {
    const ingested = await store.ingestSources({
      connection: { id: 'conn_p2_1b', channel: 'email' },
      project: { id: 'proj_p2_1b', name: 'Cobalt' },
      sources: [
        {
          id: 'sv_p2_1b_sig',
          nativeId: 'mail-p2-1b-sig',
          channel: 'email',
          allowedScope: 'outbound_approved',
          occurredAt: '2026-06-01T10:00:00Z',
          sender: { channel: 'email', nativeId: 'colin@cobalt.com', displayName: 'Colin Ryan' },
          text: body,
        },
      ],
    });
    const sv = ingested.sources[0];

    const res = await extractEmailSignatureAttributes({
      store,
      sourceId: sv.id,
      body,
      outboundApproved: true,
      approvedScopes: ['outbound_approved'],
      provider: hallucinatingProvider,
      persist: false,
    });

    assert.equal(receivedStage, 'signature_parse');
    assert.equal(receivedThinking, false);
    assert.equal(res.usedModel, true);
    assert.equal(res.attributes.length, 3);
    assert.ok(res.attributes.some((a) => a.type === 'en_name' && a.rawValue === 'Colin Ryan'));
    assert.ok(res.attributes.some((a) => a.type === 'phone' && a.normValue === '+8613800138000'));
    assert.ok(res.attributes.some((a) => a.type === 'email' && a.normValue === 'colin@cobalt.com'));

    assert.equal(res.rejectedFields.length, 3);
    assert.ok(res.rejectedFields.some((r) => r.field.value === '+8613999999999'));
    assert.ok(res.rejectedFields.some((r) => r.field.value === 'ceo-fake@cobalt.com'));
    assert.ok(res.rejectedFields.some((r) => r.field.value === 'Chief Imaginary Officer'));
  });
});

test('P2-2: Mid-zone LLM judge enforces <=3 approved quotes, attributes-only fallback, hallucination stripping, bounded adjustment & never auto-merges', async () => {
  const identityA = { id: 'id_colin_mail', channel: 'email', native_id: 'colin@cobalt.com', display_name: 'Colin Ryan' };
  const identityB = { id: 'id_colin_fs', channel: 'feishu', native_id: 'ou_colin', display_name: 'Colin' };
  const attrsA = [
    { type: 'company', raw_value: 'Cobalt Capital Ltd.', authority: 'authoritative', source: 'directory' },
    { type: 'title', raw_value: 'Managing Director', authority: 'inferred', source: 'email_signature' },
  ];
  const attrsB = [
    { type: 'company', raw_value: 'Cobalt Inc', authority: 'observed', source: 'feishu_card' },
    { type: 'title', raw_value: 'Managing Director', authority: 'observed', source: 'feishu_card' },
  ];

  // 5 sources for A (only 4 approved -> hard cap must limit to 3 quotes!), 2 sources for B
  const sourcesA = [
    { id: 'sv_a1', channel: 'email', occurred_at: '2026-05-27T09:00:00Z', allowed_scope: 'outbound_approved', text: '希望比较 Cobalt 结构方案的溢价、票息和下行保护。' },
    { id: 'sv_a2', channel: 'email', occurred_at: '2026-05-28T09:00:00Z', allowed_scope: 'outbound_approved', text: '第二封获批邮件关于 Cobalt 条款。' },
    { id: 'sv_a3', channel: 'email', occurred_at: '2026-05-29T09:00:00Z', allowed_scope: 'outbound_approved', text: '第三封获批邮件关于 Cobalt 报价。' },
    { id: 'sv_a4', channel: 'email', occurred_at: '2026-05-30T09:00:00Z', allowed_scope: 'outbound_approved', text: '第四封获批邮件（超出 3 条上限应截断）。' },
    { id: 'sv_a_secret', channel: 'email', occurred_at: '2026-05-31T09:00:00Z', allowed_scope: 'internal_only', text: 'CONFIDENTIAL_UNAPPROVED_TEXT_DO_NOT_LEAK' },
  ];
  const sourcesB = [
    { id: 'sv_b1', channel: 'feishu', occurred_at: '2026-06-04T15:00:00Z', allowed_scope: 'outbound_approved', text: 'Any update on the structure analysis for Cobalt?' },
    { id: 'sv_b_secret', channel: 'feishu', occurred_at: '2026-06-05T15:00:00Z', allowed_scope: 'internal_only', text: 'PRIVATE_CHAT_SECRET_NEVER_SEND' },
  ];

  // 1. Out-of-mid-zone score is skipped cleanly
  const outOfZone = await evaluateMidZonePairWithModel({
    identityA,
    identityB,
    attrsA,
    attrsB,
    sourcesA,
    sourcesB,
    baseScore: 14,
    provider: createMockProvider(),
  });
  assert.equal(outOfZone.skipped, true);
  assert.equal(outOfZone.scoreAdjustment, 0);
  assert.equal(outOfZone.canAutoMerge, false);

  // 2. Mock provider in mid-zone with outbound-approved scope -> max 3 quotes for A, secret excluded, bounded +1.5..+2.5
  const mockRes = await evaluateMidZonePairWithModel({
    identityA,
    identityB,
    attrsA,
    attrsB,
    sourcesA,
    sourcesB,
    baseScore: 5.0,
    approvedScopes: ['outbound_approved'],
    provider: createMockProvider(),
  });
  assert.equal(mockRes.skipped, false);
  assert.equal(mockRes.mode, 'attributes_and_quotes');
  assert.equal(mockRes.approvedQuotesCount.a, 3); // Capped at 3!
  assert.equal(mockRes.approvedQuotesCount.b, 1);
  assert.deepEqual(mockRes.excludedUnapprovedSourceIds.sort(), ['sv_a_secret', 'sv_b_secret']);
  assert.equal(mockRes.verdict, 'same');
  assert.ok(mockRes.scoreAdjustment >= 1.5 && mockRes.scoreAdjustment <= 2.5);
  assert.equal(mockRes.canAutoMerge, false);
  assert.ok(mockRes.question_for_user.length > 0);

  // 3. Unapproved sources -> strict attributes-only fallback; no secret text ever sent to provider!
  let capturedEvidence = null;
  let capturedThinking = null;
  const attributesOnlySpy = {
    name: 'anthropic',
    model: 'deepseek-flash',
    async generate({ evidence, thinking }) {
      capturedEvidence = evidence;
      capturedThinking = thinking;
      // Model tries to cite both a valid attribute AND a hallucinated quote in attributes-only mode
      const payload = {
        verdict: 'same',
        supporting: [
          { kind: 'attribute', identityId: 'id_colin_mail', attrType: 'company', ref: 'Cobalt Capital Ltd.' },
          { kind: 'quote', sourceId: 'sv_a_secret', ref: 'CONFIDENTIAL_UNAPPROVED_TEXT_DO_NOT_LEAK' },
          { kind: 'attribute', identityId: 'id_colin_mail', attrType: 'phone', ref: '+8619999999999' },
        ],
        conflicting: [],
        question_for_user: '请确认 Colin 邮箱与飞书是否为同一人？',
      };
      return { rawText: JSON.stringify(payload), jsonText: JSON.stringify(payload), model: 'deepseek-flash' };
    },
  };

  const attrOnlyRes = await evaluateMidZonePairWithModel({
    identityA,
    identityB,
    attrsA,
    attrsB,
    sourcesA,
    sourcesB,
    baseScore: 5.0,
    approvedScopes: ['none_matching'], // Nothing approved!
    provider: attributesOnlySpy,
  });

  assert.equal(capturedThinking, true); // §4.5: thinking enabled for mid-zone judge
  assert.equal(attrOnlyRes.mode, 'attributes_only');
  assert.equal(capturedEvidence.identityA.quotes.length, 0);
  assert.equal(capturedEvidence.identityB.quotes.length, 0);
  assert.ok(!JSON.stringify(capturedEvidence).includes('CONFIDENTIAL_UNAPPROVED_TEXT_DO_NOT_LEAK'));
  assert.ok(!JSON.stringify(capturedEvidence).includes('PRIVATE_CHAT_SECRET_NEVER_SEND'));
  // Hallucinated quote & hallucinated phone stripped; real company attribute retained -> +1.5
  assert.equal(attrOnlyRes.supporting.length, 1);
  assert.equal(attrOnlyRes.strippedHallucinations.length, 2);
  assert.equal(attrOnlyRes.verdict, 'same');
  assert.equal(attrOnlyRes.scoreAdjustment, 1.5);
  assert.equal(attrOnlyRes.canAutoMerge, false);

  // 4. All supporting evidence hallucinated -> verdict MUST downgrade from 'same' to 'unknown' (adjustment = 0)
  const pureHallucinationProvider = {
    name: 'openai',
    model: 'deepseek-flash',
    async generate() {
      const payload = {
        verdict: 'same',
        supporting: [
          { kind: 'quote', sourceId: 'sv_a1', ref: 'This sentence was totally fabricated by the LLM' },
        ],
        conflicting: [],
        question_for_user: 'Is this the same person?',
      };
      return { rawText: JSON.stringify(payload), jsonText: JSON.stringify(payload) };
    },
  };

  const downgradedRes = await evaluateMidZonePairWithModel({
    identityA,
    identityB,
    attrsA,
    attrsB,
    sourcesA,
    sourcesB,
    baseScore: 5.0,
    approvedScopes: ['outbound_approved'],
    provider: pureHallucinationProvider,
  });
  assert.equal(downgradedRes.rawVerdict, 'same');
  assert.equal(downgradedRes.verdict, 'unknown');
  assert.equal(downgradedRes.verdictDowngraded, true);
  assert.equal(downgradedRes.supporting.length, 0);
  assert.equal(downgradedRes.strippedHallucinations.length, 1);
  assert.equal(downgradedRes.scoreAdjustment, 0);
  assert.equal(downgradedRes.canAutoMerge, false);
});

test('P2-3: Content continuity signal (+2 boost) links Colin May 27 Outlook email -> June 4 Feishu follow-up and rejects stale/unrelated pairs', async () => {
  await withTempStore(async (store) => {
    // Ingest Colin email (no phone/company overlap, only partial name + same project = 3.5 -> below minScore 6 without continuity!)
    await store.ingestSources({
      connection: { id: 'conn_outlook', channel: 'email' },
      project: { id: 'proj_cobalt', name: 'Project Cobalt' },
      sources: [
        {
          id: 'sv_colin_mail',
          nativeId: 'mail-0527',
          channel: 'email',
          occurredAt: '2026-05-27T09:30:00+08:00',
          sender: {
            channel: 'email',
            nativeId: 'colin@cobalt.com',
            displayName: 'Colin Ryan',
          },
          text: 'Hi Andy，希望比较 Cobalt 结构方案的溢价、票息和下行保护。',
        },
        {
          id: 'sv_unrelated_mail',
          nativeId: 'mail-0528',
          channel: 'email',
          occurredAt: '2026-05-28T09:30:00+08:00',
          sender: {
            channel: 'email',
            nativeId: 'bob@vendor.com',
            displayName: 'Bob Smith',
          },
          text: 'Please confirm Friday office catering menu and parking passes.',
        },
      ],
    });

    await store.ingestSources({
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
          },
          metadata: { chatId: 'oc_cobalt' },
          text: 'Any update on the structure analysis?',
        },
        // Stale follow-up 35 days later (outside 14-day window)
        {
          id: 'sv_stale_chat',
          nativeId: 'om_0701',
          channel: 'feishu',
          occurredAt: '2026-07-01T15:10:00+08:00',
          sender: {
            channel: 'feishu',
            tenantKey: 't_ext',
            nativeId: 'ou_colin_late',
            displayName: 'Colin Late',
          },
          metadata: { chatId: 'oc_other' },
          text: 'Any update on the structure analysis for Cobalt?',
        },
      ],
    });

    const continuity = detectContentContinuitySignals(store, { windowDays: 14 });
    assert.equal(continuity.signals.length, 1);
    const sig = continuity.signals[0];
    assert.equal(sig.weight, 2);
    assert.equal(sig.earlierSourceId, 'sv_colin_mail');
    assert.equal(sig.laterSourceId, 'sv_colin_chat');
    assert.ok(sig.gapDays > 7 && sig.gapDays < 9);
    assert.ok(sig.matchedConcepts.includes('structure'));

    // Verify +2 boost directly in scoreIdentityPair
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
      projectIds: new Set(['proj_cobalt']),
      threadIds: new Set(),
      ...overrides,
    });

    const pA = mkProf({ parsedNames: [normalizeName('Colin Ryan')], companyTokens: new Set(['cobalt']) });
    const pB = mkProf({ parsedNames: [normalizeName('Colin')] });
    const withoutCont = scoreIdentityPair(pA, pB);
    const withCont = scoreIdentityPair(pA, pB, { contentContinuity: sig });
    assert.equal(withCont.score - withoutCont.score, 2);
    assert.ok(withCont.breakdown.some((b) => b.signal === 'content_continuity' && b.weight === 2));

    // Integration with recomputeIdentitySuggestions:
    // Without continuity, Colin mail + Colin feishu score = +2 (name) +1.5 (project) = 3.5 (< 5.5)
    // With continuity (+2), score becomes 5.5 -> meets minScore 5.5 and enters suggestions!
    const withoutP2 = recomputeIdentitySuggestions(store, { minScore: 5.5 });
    assert.equal(withoutP2.suggestions.length, 0);

    const withP2 = recomputeIdentitySuggestions(store, {
      minScore: 5.5,
      continuityPairs: continuity.pairMap,
    });
    assert.equal(withP2.suggestions.length, 1);
    assert.equal(withP2.suggestions[0].score, 5.5);
    assert.ok(withP2.suggestions[0].breakdown.some((b) => b.signal === 'content_continuity' && b.weight === 2));
  });
});

test('P2-4: Logistic weight calibration on synthetic history, DB history & >=0.995 precision gate for optional high-confidence auto-merge', async () => {
  // 1. Minimum sample threshold guard (< 50 samples -> returns calibrated: false & default weights)
  const smallHistory = Array.from({ length: 12 }, (_, idx) => ({
    label: idx % 2 === 0 ? 'same' : 'different',
    breakdown: idx % 2 === 0
      ? [{ signal: 'phone_match' }, { signal: 'company_match' }]
      : [{ signal: 'name_same_surname' }, { signal: 'company_conflict' }],
  }));
  const tooSmall = calibrateScoringWeights(smallHistory, { minSamples: 50 });
  assert.equal(tooSmall.calibrated, false);
  assert.equal(tooSmall.reason, 'insufficient_samples');
  assert.equal(tooSmall.sampleCount, 12);
  assert.deepEqual(tooSmall.weights, DEFAULT_SIGNAL_WEIGHTS);

  // 2. Sufficient synthetic decision history (80 pairs):
  //    - 45 positive ('same') pairs: strong phone/signature + content_continuity + company_match
  //    - 35 negative ('different') pairs: noisy name_same_surname + same_project_or_thread + company_conflict
  const history = [];
  for (let i = 0; i < 45; i += 1) {
    history.push({
      label: 'same',
      breakdown: i % 2 === 0
        ? [{ signal: 'phone_match' }, { signal: 'name_pinyin_or_bilingual' }, { signal: 'content_continuity' }]
        : [{ signal: 'signature_or_email_match' }, { signal: 'company_match' }, { signal: 'content_continuity' }],
    });
  }
  for (let i = 0; i < 35; i += 1) {
    history.push({
      label: 'different',
      breakdown: i % 2 === 0
        ? [{ signal: 'name_same_surname' }, { signal: 'same_project_or_thread' }, { signal: 'company_conflict' }]
        : [{ signal: 'name_same_surname' }, { signal: 'same_project_or_thread' }],
    });
  }

  const cal = calibrateScoringWeights(history, { minSamples: 50 });
  assert.equal(cal.calibrated, true);
  assert.equal(cal.sampleCount, 80);
  assert.equal(cal.positiveCount, 45);
  assert.equal(cal.negativeCount, 35);
  assert.equal(cal.empiricalPrecision, Number((45 / 80).toFixed(6)));
  // Training log-loss must strictly decrease!
  assert.ok(cal.trainingMetrics.finalLogLoss < cal.trainingMetrics.initialLogLoss);
  assert.ok(cal.trainingMetrics.accuracy >= 0.9);
  // Noisy `name_same_surname` weight decreases while predictive `content_continuity` increases
  assert.ok(cal.weights.name_same_surname < DEFAULT_SIGNAL_WEIGHTS.name_same_surname);
  assert.ok(cal.weights.content_continuity > DEFAULT_SIGNAL_WEIGHTS.content_continuity);
  // Unseen safety signal stays anchored at safe default (-6)
  assert.equal(cal.weights.co_participant_interaction, DEFAULT_SIGNAL_WEIGHTS.co_participant_interaction);

  // 3. High-confidence auto-merge eligibility guard invariants
  assert.equal(
    evaluateAutoMergeEligibility({
      adminEnabled: false,
      empiricalPrecision: 0.999,
      score: 15,
      ruleScore: 15,
      sampleCount: 250,
    }).eligible,
    false,
  );
  assert.equal(
    evaluateAutoMergeEligibility({
      adminEnabled: true,
      empiricalPrecision: 0.994, // Below 0.995!
      score: 15,
      ruleScore: 15,
      sampleCount: 250,
    }).eligible,
    false,
  );
  assert.equal(
    evaluateAutoMergeEligibility({
      adminEnabled: true,
      empiricalPrecision: 0.998,
      score: 15,
      ruleScore: 15,
      hasCannotConstraint: true,
      sampleCount: 250,
    }).eligible,
    false,
  );
  assert.equal(
    evaluateAutoMergeEligibility({
      adminEnabled: true,
      empiricalPrecision: 0.998,
      score: 15,
      ruleScore: 15,
      hasCoParticipantInteraction: true,
      sampleCount: 250,
    }).eligible,
    false,
  );
  // Principle §1: model lift alone MUST NEVER push a pair into auto-merge!
  const modelLiftCheck = evaluateAutoMergeEligibility({
    adminEnabled: true,
    empiricalPrecision: 0.999,
    score: 13.0,
    ruleScore: 10.5, // Below minAutoMergeScore (12), only lifted by model
    minAutoMergeScore: 12,
    breakdown: [{ signal: 'mid_zone_model_judge', weight: 2.5 }],
    sampleCount: 250,
  });
  assert.equal(modelLiftCheck.eligible, false);
  assert.ok(modelLiftCheck.reasons.includes('model_verdict_cannot_trigger_auto_merge'));

  // All criteria satisfied using a verified calibration produced by calibrateScoringWeights -> eligible!
  const verifiedHighPrecisionHistory = [
    ...Array.from({ length: 205 }, () => ({
      label: 1,
      score: 14.5,
      predictedPositive: true,
      breakdown: [
        { signal: 'phone_exact', weight: 8 },
        { signal: 'company_match', weight: 3 },
        { signal: 'name_pinyin_or_bilingual', weight: 2 },
        { signal: 'same_project_or_thread', weight: 1.5 },
      ],
    })),
    ...Array.from({ length: 45 }, () => ({
      label: 0,
      score: 1.5,
      predictedPositive: false,
      breakdown: [
        { signal: 'name_surname_only', weight: 0.5 },
        { signal: 'company_conflict', weight: -3 },
      ],
    })),
  ];
  const verifiedCalibration = calibrateScoringWeights(verifiedHighPrecisionHistory, {
    minSamples: 50,
    minAutoMergeScore: 12,
  });
  const eligibleRes = evaluateAutoMergeEligibility({
    adminEnabled: true,
    calibration: verifiedCalibration,
    score: 14.5,
    ruleScore: 14.5,
    minAutoMergeScore: 12,
    hasCannotConstraint: false,
    hasCoParticipantInteraction: false,
    minSamples: 50,
  });
  assert.equal(eligibleRes.eligible, true);
  assert.deepEqual(eligibleRes.reasons, []);

  // 4. End-to-end DB test: recomputeIdentitySuggestionsWithP2 respects auto-merge gate & never auto-merges mid-zone model lift
  await withTempStore(async (store) => {
    // High-confidence pair (phone +8, name +2, company +3, project +1.5 = 14.5)
    await store.ingestSources({
      connection: { id: 'c_mail', channel: 'email' },
      project: { id: 'p_1', name: 'Cobalt' },
      sources: [
        {
          nativeId: 'm_hi',
          channel: 'email',
          occurredAt: '2026-06-01T10:00:00Z',
          sender: {
            channel: 'email',
            nativeId: 'colin@cobalt.com',
            displayName: 'Colin Ryan',
            attrs: [
              { type: 'phone', rawValue: '+8613800138000', source: 'email_signature' },
              { type: 'company', rawValue: 'Cobalt Capital Ltd.', source: 'email_signature' },
            ],
          },
          text: 'Cobalt structure proposal.',
        },
      ],
    });

    await store.ingestSources({
      connection: { id: 'c_fs', channel: 'feishu' },
      project: { id: 'p_1', name: 'Cobalt' },
      sources: [
        {
          nativeId: 'f_hi',
          channel: 'feishu',
          occurredAt: '2026-06-02T10:00:00Z',
          sender: {
            channel: 'feishu',
            nativeId: 'ou_colin',
            displayName: 'Colin',
            attrs: [
              { type: 'phone', rawValue: '138-0013-8000', source: 'feishu_card' },
              { type: 'company', rawValue: 'Cobalt Inc', source: 'feishu_card' },
            ],
          },
          text: 'Following up on Cobalt structure.',
        },
      ],
    });

    // Mid-zone pair: Alice email & Feishu in different projects with no continuity overlap ->
    // ruleScore = +2 (name) +3 (company) = 5.0 (strictly in mid-zone [3, 8], below minScore 6).
    // Mid-zone model judge lifts her to 7.0 -> enters suggestions, NEVER auto-merges!
    await store.ingestSources({
      connection: { id: 'c_mail_alice', channel: 'email' },
      project: { id: 'p_alpha_mail', name: 'Alpha Mail' },
      sources: [
        {
          nativeId: 'm_mid',
          channel: 'email',
          allowedScope: 'outbound_approved',
          occurredAt: '2026-06-01T11:00:00Z',
          sender: {
            channel: 'email',
            nativeId: 'alice@alpha.com',
            displayName: 'Alice Wang',
            attrs: [{ type: 'company', rawValue: 'Alpha Fund', source: 'directory' }],
          },
          text: 'Quarterly budget review notes.',
        },
      ],
    });
    await store.ingestSources({
      connection: { id: 'c_fs_alice', channel: 'feishu' },
      project: { id: 'p_alpha_chat', name: 'Alpha Chat' },
      sources: [
        {
          nativeId: 'f_mid',
          channel: 'feishu',
          allowedScope: 'outbound_approved',
          occurredAt: '2026-06-02T11:00:00Z',
          sender: {
            channel: 'feishu',
            nativeId: 'ou_alice',
            displayName: 'Alice',
            attrs: [{ type: 'company', rawValue: 'Alpha Fund Ltd.', source: 'feishu_card' }],
          },
          text: 'Checking office travel schedule.',
        },
      ],
    });

    // Precision < 0.995 -> NO auto-merge even with adminEnabled: true
    const blockedAuto = await recomputeIdentitySuggestionsWithP2(store, {
      minScore: 6,
      provider: createMockProvider(),
      outboundPolicy: { approvedScopes: ['outbound_approved'] },
      highConfidenceAutoMerge: {
        adminEnabled: true,
        empiricalPrecision: 0.99,
        sampleCount: 300,
        minAutoMergeScore: 12,
      },
    });
    assert.equal(blockedAuto.autoMergedCount, 0);
    assert.equal(store.getStats().counts.people, 4);

    // Seed audited DB history (>=200 positive + negative user decisions) so DB-backed precision gate passes honestly
    const insertEv = store.db.prepare(
      `INSERT INTO identity_event (id, event_type, actor, payload_json, created_at) VALUES (?, ?, 'user', ?, ?)`,
    );
    for (let i = 0; i < 205; i += 1) {
      insertEv.run(
        `iev_cal_pos_${i}`,
        'confirm',
        JSON.stringify({
          decision: 'same',
          score: 14.5,
          predictedPositive: true,
          breakdown: [{ signal: 'phone_match' }, { signal: 'company_match' }, { signal: 'content_continuity' }],
        }),
        '2026-06-10T00:00:00Z',
      );
    }
    for (let i = 0; i < 1; i += 1) {
      insertEv.run(
        `iev_cal_neg_${i}`,
        'reject',
        JSON.stringify({
          decision: 'different',
          score: 1.5,
          breakdown: [{ signal: 'name_same_surname' }, { signal: 'company_conflict' }],
        }),
        '2026-06-10T00:00:00Z',
      );
    }

    // Verified DB precision >= 0.995 + adminEnabled: true -> ONLY Colin (ruleScore >= 12) auto-merges;
    // Alice (ruleScore = 5.0, model-lifted to 7.0) stays suggested and NEVER auto-merges!
    const allowedAuto = await recomputeIdentitySuggestionsWithP2(store, {
      minScore: 6,
      provider: createMockProvider(),
      outboundPolicy: { approvedScopes: ['outbound_approved'] },
      highConfidenceAutoMerge: {
        adminEnabled: true,
        minAutoMergeScore: 7, // Even if threshold were 7, Alice's ruleScore is 5 (< 7) -> model-only lift blocked!
      },
    });
    assert.equal(allowedAuto.autoMergedCount, 1);
    assert.equal(store.getStats().counts.people, 3); // 4 -> 3 (Colin merged, Alice NOT merged!)
    assert.equal(allowedAuto.suggestions.length, 1);
    assert.equal(allowedAuto.suggestions[0].native_id, 'ou_alice');
    assert.equal(allowedAuto.suggestions[0].evidence.ruleScore, 5);
    assert.equal(allowedAuto.suggestions[0].score, 7);
    assert.equal(allowedAuto.suggestions[0].evidence.modelJudge.verdict, 'same');
    assert.equal(allowedAuto.suggestions[0].evidence.modelJudge.canAutoMerge, false);

    // 5. DB-backed calibrateScoringWeights(store) reads confirmed/rejected history from both identity_link and identity_event
    // Reject Alice's suggested link -> becomes a rejected identity_link with preserved breakdown
    const aliceSug = allowedAuto.suggestions[0];
    store.decideIdentitySuggestion({
      identityId: aliceSug.identity_id,
      personId: aliceSug.person_id,
      decision: 'different',
    });
    const dbCal = calibrateScoringWeights(store, { minSamples: 50 });
    assert.equal(dbCal.calibrated, true);
    // 205 confirm events + 1 reject event + 1 rejected identity_link (Alice) = 207 (system auto-merge excluded!)
    assert.equal(dbCal.sampleCount, 207);
    assert.equal(dbCal.positiveCount, 205);
    assert.equal(dbCal.negativeCount, 2);
    assert.ok(dbCal.trainingMetrics.finalLogLoss < dbCal.trainingMetrics.initialLogLoss);
  });
});
