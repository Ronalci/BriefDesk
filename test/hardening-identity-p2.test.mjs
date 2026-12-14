import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStore } from '../src/db/store.mjs';
import { recomputeIdentitySuggestions } from '../src/identity/matcher.mjs';
import {
  calibrateScoringWeights,
  detectContentContinuitySignals,
  evaluateAutoMergeEligibility,
  evaluateMidZonePairWithModel,
  extractEmailSignatureAttributes,
  isSourceApprovedForOutbound,
  recomputeIdentitySuggestionsWithP2,
  verifySignatureFieldInRawText,
} from '../src/identity/p2-assist.mjs';

const NOW = '2026-12-12T00:00:00Z';
const AUTO_MERGE = { adminEnabled: true };
const SCORE = { adminEnabled: true, score: 15, ruleScore: 15 };
const UNKNOWN = { verdict: 'unknown', supporting: [], conflicting: [], question_for_user: '' };

async function tempStore(t) {
  const dir = await mkdtemp(join(tmpdir(), 'briefdesk-identity-hardening-'));
  const store = createStore({ dbPath: join(dir, 'identity.sqlite'), vaultDir: join(dir, 'vault') });
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return store;
}

async function ingest(store, id, {
  channel = 'email',
  nativeId = channel === 'email' ? `${id}@atlas.example` : id,
  displayName = 'Alice Atlas',
  attrs = [],
  text = '',
  metadata = {},
  allowedScope = 'internal',
  retracted = false,
} = {}) {
  const connectionId = `conn_${id}`;
  const result = await store.ingestSources({
    connection: { id: connectionId, channel },
    sources: [{
      id,
      nativeId: `message_${id}`,
      occurredAt: NOW,
      allowedScope,
      retracted,
      sender: { channel, nativeId, displayName, attrs },
      text,
      metadata,
    }],
  });
  return { id, connectionId, nativeId, identityId: result.sources[0].senderIdentityId };
}

function personId(store, identity) {
  const link = store.db.prepare(
    "SELECT person_id FROM identity_link WHERE identity_id = ? AND status IN ('auto', 'confirmed')",
  ).get(identity.identityId);
  return store.resolvePersonId(link.person_id);
}

function spyProvider(reply = UNKNOWN) {
  const requests = [];
  return {
    name: 'test-provider',
    requests,
    async generate(request) {
      requests.push(request);
      return { jsonText: JSON.stringify(typeof reply === 'function' ? reply(request) : reply) };
    },
  };
}

function setConnectionStatus(store, source, status) {
  store.db.prepare('UPDATE connection SET status = ? WHERE id = ?').run(status, source.connectionId);
}

test('P0-15 checks live connection and source state for signature calls and ignores forged source metadata', async (t) => {
  const store = await tempStore(t);
  const body = 'Hello there.\n--\nEmail: alice@atlas.example';
  const message = await ingest(store, 'signature', { text: body });
  const snapshot = { id: message.id, connectionStatus: 'active', retracted: 0, allowed_scope: 'approved' };
  const provider = spyProvider({ fields: [] });
  const options = { store, source: snapshot, body, provider, persist: false };

  assert.equal(isSourceApprovedForOutbound(snapshot, true, store), true);
  assert.equal(isSourceApprovedForOutbound(snapshot, true), false);
  assert.equal(isSourceApprovedForOutbound(snapshot, { approvedScopes: ['approved'] }, store), false);
  assert.equal(isSourceApprovedForOutbound({ id: 'nonexistent' }, true, store), false);
  assert.equal(isSourceApprovedForOutbound({ ...snapshot, outboundApproved: false }, true, store), false);
  assert.equal((await extractEmailSignatureAttributes({ ...options, outboundApproved: true })).usedModel, true);
  assert.equal(provider.requests[0].evidence[0].text, 'Email: alice@atlas.example');

  for (const status of ['paused', 'revoked', 'error']) {
    setConnectionStatus(store, message, status);
    const allowlist = { approvedSourceIds: [message.id], approvedConnectionIds: [message.connectionId] };
    assert.equal(isSourceApprovedForOutbound(snapshot, allowlist, store), false, status);
    assert.equal(isSourceApprovedForOutbound(snapshot, true, store), false, status);
    const result = await extractEmailSignatureAttributes({ ...options, outboundPolicy: allowlist });
    assert.equal(result.usedModel, false, status);
    assert.equal(result.outboundApproved, false, status);
    assert.ok(result.attributes.some((attr) => attr.normValue === 'alice@atlas.example'));
  }

  setConnectionStatus(store, message, 'active');
  const substituted = await extractEmailSignatureAttributes({
    ...options, body: '--\nEmail: private@atlas.example', outboundApproved: true,
  });
  assert.equal(substituted.usedModel, false);
  store.db.prepare('UPDATE source_version SET retracted = 1 WHERE id = ?').run(message.id);
  assert.equal(isSourceApprovedForOutbound(snapshot, { approvedChannels: ['email'] }, store), false);
  assert.equal((await extractEmailSignatureAttributes({ ...options, outboundApproved: true })).usedModel, false);
  assert.equal(provider.requests.length, 1);
});

test('P0-15 model requests carry only approved live quotes and numeric rule signals', async (t) => {
  const store = await tempStore(t);
  const secret = 'nightjar obsidian helix';
  const privateAttr = 'PRIVATE_SIGNATURE_ATTRIBUTE';
  const a = await ingest(store, 'private-a', {
    text: secret,
    attrs: [{ type: 'title', rawValue: privateAttr, source: 'email_signature' }],
  });
  const b = await ingest(store, 'private-b', {
    channel: 'wecom', text: secret, allowedScope: 'external',
  });
  const approved = await ingest(store, 'approved', {
    nativeId: a.nativeId, allowedScope: 'external', text: 'Authorized discussion from the active archive.',
  });
  const paused = await ingest(store, 'paused', {
    nativeId: a.nativeId, allowedScope: 'external', text: 'PAUSED_PRIVATE_QUOTE',
  });
  const revoked = await ingest(store, 'revoked', {
    nativeId: a.nativeId, allowedScope: 'external', text: 'REVOKED_PRIVATE_QUOTE',
  });
  const retracted = await ingest(store, 'retracted', {
    nativeId: a.nativeId, allowedScope: 'external', text: 'RETRACTED_PRIVATE_QUOTE', retracted: true,
  });
  setConnectionStatus(store, paused, 'paused');
  setConnectionStatus(store, revoked, 'revoked');

  const policy = { approvedSourceIds: [approved.id, paused.id, revoked.id, retracted.id] };
  const provider = spyProvider();
  const result = await recomputeIdentitySuggestionsWithP2(store, { provider, outboundPolicy: policy });
  const signal = result.continuitySignals.find((item) => item.earlierSourceId === a.id || item.laterSourceId === a.id);
  assert.ok(signal, 'local comparison retains continuity for active, unapproved sources');
  assert.ok(!signal.detail.includes('nightjar'));
  assert.equal(provider.requests.length, 1);
  const request = provider.requests[0];
  const quotes = [request.evidence.identityA, request.evidence.identityB].flatMap((side) => side.quotes);
  assert.deepEqual(quotes.map((quote) => quote.sourceId), [approved.id]);
  assert.ok(quotes[0].text.startsWith('Authorized discussion'));
  assert.ok(request.context.ruleBreakdown.some((rule) => rule.signal === 'content_continuity'));
  assert.ok(request.context.ruleBreakdown.every((rule) => Object.keys(rule).sort().join(',') === 'signal,weight'));

  setConnectionStatus(store, b, 'revoked');
  assert.equal(detectContentContinuitySignals(store).signals.length, 0);
  await evaluateMidZonePairWithModel({
    store,
    identityIdA: a.identityId,
    identityIdB: b.identityId,
    baseScore: 5,
    provider,
    sourcesA: [{ id: approved.id, text: 'FORGED_APPROVED_QUOTE' }, { id: b.id }],
    sourcesB: [{ id: b.id, connectionStatus: 'active', retracted: 0, text: secret }, { id: approved.id }],
    outboundPolicy: true,
    breakdown: [
      { signal: 'content_continuity', weight: 2, detail: secret, matchedQuotes: [secret] },
      { signal: 'name_exact', weight: 3, detail: privateAttr },
      { signal: secret, weight: 50 },
    ],
  });
  assert.deepEqual(provider.requests[1].context.ruleBreakdown, [
    { signal: 'content_continuity', weight: 2 }, { signal: 'name_exact', weight: 3 },
  ]);
  assert.deepEqual(provider.requests[1].evidence.identityA.quotes, [quotes[0]]);
  assert.deepEqual(provider.requests[1].evidence.identityB.quotes, []);
  const payload = JSON.stringify(provider.requests);
  for (const term of ['nightjar', privateAttr, 'PAUSED_PRIVATE_QUOTE', 'REVOKED_PRIVATE_QUOTE',
    'RETRACTED_PRIVATE_QUOTE', 'FORGED_APPROVED_QUOTE']) {
    assert.ok(!payload.includes(term), term);
  }
});

test('P0-15 accepts at most three unique short quotes and fails closed on detached versions', async (t) => {
  const store = await tempStore(t);
  const body = 'Verified active version. '.repeat(20);
  const a = await ingest(store, 'cap-a', { text: body });
  const b = await ingest(store, 'cap-b', { channel: 'wecom' });
  const additional = [];
  for (let i = 0; i < 3; i += 1) {
    additional.push(await ingest(store, `cap-extra-${i}`, { nativeId: a.nativeId, text: body }));
  }
  const provider = spyProvider();
  const sourcesA = [a, a, ...additional];
  await evaluateMidZonePairWithModel({
    store, identityIdA: a.identityId, identityIdB: b.identityId, baseScore: 5, sourcesA,
    provider, outboundPolicy: true, maxQuotesPerIdentity: 10, maxQuoteChars: 1000,
  });
  const quotes = provider.requests[0].evidence.identityA.quotes;
  assert.deepEqual(quotes.map((quote) => quote.sourceId), [a.id, additional[0].id, additional[1].id]);
  assert.ok(quotes.every((quote) => quote.text.length <= 180));

  await evaluateMidZonePairWithModel({
    identityA: { id: a.identityId }, identityB: { id: b.identityId }, baseScore: 5,
    sourcesA: [{ id: a.id, retracted: 0, connection: { status: 'active' }, text: body }],
    provider, outboundPolicy: true,
  });
  assert.equal(provider.requests[1].evidence.mode, 'attributes_only');
  assert.deepEqual(provider.requests[1].evidence.identityA.quotes, []);
  assert.ok(!JSON.stringify(provider.requests[1]).includes('Verified active version'));
});

test('P1-13 requires complete email and phone tokens and exact offsets inside the cited text', () => {
  for (const [type, value, signature, quote] of [
    ['email', 'ice@example.com', 'Email: alice@example.com', 'ice@example.com'],
    ['email', 'alice@example.com', 'Email: alice@example.com.evil', 'alice@example.com'],
    ['email', 'alice@example.com', 'Email: alice@example.com9', 'alice@example.com'],
    ['email', 'alice@example.com', 'Email: alice@example.com+private', 'alice@example.com'],
    ['email', 'alice@example.com', 'Email: primary!alice@example.com', 'alice@example.com'],
    ['email', 'alice@example.com', 'Email: alice@example.com\nBackup: bob@example.com', 'Backup: bob@example.com'],
    ['phone', '13800138000', 'Tel: 9913800138000', '13800138000'],
    ['phone', '+8613800138000', 'Tel: +861380013800012345', '+8613800138000'],
    ['phone', '+8613800138000', 'Case REF13800138000', '13800138000'],
    ['phone', '+8613800138000', 'Case 13800138000ABC', '13800138000'],
    ['phone', '+8613800138000', 'Case REF-13800138000', '13800138000'],
    ['phone', '+8613800138000', 'Case 13800138000-REF', '13800138000'],
    ['phone', '+8613800138000', 'Split: 13800\n138000', 'Split: 13800\n138000'],
    ['phone', '+8613800138000', 'Tel: +86 138-0013-8000 ext. 42', '+86 138-0013-8000'],
    ['phone', '+8613800138000', 'Main: 13800138000\nBackup: 13900139000', 'Backup: 13900139000'],
  ]) {
    assert.equal(verifySignatureFieldInRawText({ type, value, quote }, signature).ok, false, signature);
  }

  const prefix = '正文与表情 📝\n--\n';
  const signature = 'İlk: alice@example.com\nEmail: <Alice@Example.COM>.\nTel: (+86) 138 0013 8000 ext. 42';
  const body = prefix + signature;
  for (const [field, token, normalized] of [
    [{ type: 'email', value: 'alice@example.com', quote: 'email: <alice@example.com>' },
      'Alice@Example.COM', 'alice@example.com'],
    [{ type: 'phone', value: '+8613800138000', quote: 'Tel: (+86) 138 0013 8000 ext. 42' },
      '(+86) 138 0013 8000 ext. 42', '+8613800138000'],
  ]) {
    const result = verifySignatureFieldInRawText(field, signature, prefix.length);
    assert.equal(result.ok, true);
    const attr = result.attr;
    assert.equal(attr.normValue, normalized);
    assert.equal(attr.quote, token);
    assert.equal(signature.slice(attr.startOffset, attr.endOffset), token);
    assert.equal(body.slice(attr.bodyStartOffset, attr.bodyEndOffset), token);
  }
});

test('P1-13 rejects partial or fabricated signature fields before persisting', async (t) => {
  const store = await tempStore(t);
  const body = 'Update.\n--\nAlice Atlas\nEmail: alice@atlas.example\nPhone: (+1) 415 555 2671';
  const source = await ingest(store, 'signature-model', { text: body });
  const provider = spyProvider({ fields: [
    { type: 'email', value: 'ice@atlas.example', quote: 'ice@atlas.example' },
    { type: 'email', value: 'invented@atlas.example', quote: 'invented@atlas.example' },
    { type: 'email', value: 'alice@atlas.example', quote: 'Email: alice@atlas.example' },
    { type: 'phone', value: '+14155552671', quote: '(+1) 415 555 2671' },
    { type: 'title', value: 'Chief Fabrication Officer', quote: 'Chief Fabrication Officer' },
  ] });
  const result = await extractEmailSignatureAttributes({
    store, sourceId: source.id, identityId: source.identityId, provider, outboundApproved: true,
  });
  assert.equal(result.usedModel, true);
  assert.equal(result.rejectedFields.length, 3);
  const persisted = store.db.prepare(
    "SELECT norm_value FROM identity_attr WHERE source = 'email_signature' ORDER BY type",
  ).all();
  assert.deepEqual(persisted.map((row) => row.norm_value), ['alice@atlas.example', '+14155552671']);
});

test('P1-13 validates typed, identity-bound citations and deduplicates before scoring', async (t) => {
  const store = await tempStore(t);
  const rawCompany = 'Citrine Ledger, LLC';
  const attrs = [{ type: 'company', rawValue: rawCompany, normValue: 'citrine ledger', source: 'directory' }];
  const a = await ingest(store, 'citations-a', { text: 'Finance signed the ledger after review.', attrs });
  const b = await ingest(store, 'citations-b', {
    channel: 'wecom', text: 'Finance signed the ledger after review.',
    attrs: [{ type: 'title', rawValue: 'Risk Officer', source: 'directory' }],
  });
  const attr = { kind: 'attribute', identityId: a.identityId, attrType: 'company', ref: rawCompany };
  const quote = { kind: 'quote', identityId: a.identityId, sourceId: a.id, ref: 'signed the ledger' };
  const invalid = [
    { ...quote, identityId: b.identityId },
    { ...quote, identityId: 'unknown-identity' },
    { ...quote, identityId: undefined },
    { ...quote, sourceId: undefined },
    { ...quote, ref: 'unseen text' },
    { ...attr, identityId: b.identityId },
    { ...attr, identityId: 'unknown-identity' },
    { ...attr, identityId: undefined },
    { ...attr, attrType: 'title' },
    { ...attr, attrType: undefined },
    { ...attr, sourceId: b.id },
    { ...attr, ref: 'Citrine' },
    rawCompany,
  ];
  const evaluate = (output) => evaluateMidZonePairWithModel({
    store, identityIdA: a.identityId, identityIdB: b.identityId, baseScore: 5,
    approvedSourceIds: [a.id, b.id], provider: spyProvider({ ...UNKNOWN, ...output }),
  });

  const same = await evaluate({
    verdict: 'same',
    supporting: [...invalid, attr, { ...attr, ref: '  CITRINE  LEDGER ' }, quote, { ...quote, ref: 'after review' }],
  });
  assert.equal(same.verdict, 'same');
  assert.equal(same.strippedHallucinations.length, invalid.length);
  assert.equal(same.supporting.length, 2);
  assert.equal(same.scoreAdjustment, 2);

  const different = await evaluate({
    verdict: 'different',
    conflicting: [...invalid, quote, { ...quote, ref: 'FINANCE SIGNED' }, quote],
  });
  assert.equal(different.verdict, 'different');
  assert.equal(different.conflicting.length, 1);
  assert.equal(different.scoreAdjustment, -2);

  for (const output of [
    { verdict: 'same', supporting: invalid },
    { verdict: 'different', conflicting: invalid },
    { verdict: 'same', supporting: [quote], conflicting: [{ ...quote, ref: 'after review' }] },
  ]) {
    const result = await evaluate(output);
    assert.equal(result.verdict, 'unknown');
    assert.equal(result.scoreAdjustment, 0);
  }
});

const POSITIVE = { label: 'same', breakdown: [{ signal: 'phone_match' }] };
const NEGATIVE = { label: 'different', breakdown: [{ signal: 'company_conflict' }] };

function seedDecisions(store, count = 200, { actor = 'user', negatives = 1 } = {}) {
  const insert = store.db.prepare(
    'INSERT INTO identity_event (id, event_type, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  for (let i = 0; i < count; i += 1) insert.run(`${actor}-yes-${i}`, 'confirm', actor, JSON.stringify(POSITIVE), NOW);
  for (let i = 0; i < negatives; i += 1) {
    insert.run(`${actor}-no-${i}`, 'reject', actor, JSON.stringify({ ...NEGATIVE, predictedPositive: false }), NOW);
  }
}

test('P0-16 calibration requires both classes and enough audited positive predictions', () => {
  const calibrate = (samples, minSamples) => calibrateScoringWeights(samples, { minSamples, iterations: 1 });
  for (const calibration of [
    calibrate([POSITIVE, NEGATIVE], 1),
    calibrate(Array.from({ length: 100 }, () => POSITIVE)),
    calibrate([POSITIVE, ...Array.from({ length: 100 }, () => ({ ...NEGATIVE, predictedPositive: false }))]),
  ]) {
    assert.equal(calibration.empiricalPrecision, 0);
    assert.equal(evaluateAutoMergeEligibility({ ...SCORE, calibration }).eligible, false);
  }

  const calibration = calibrate([...Array.from({ length: 200 }, () => POSITIVE), NEGATIVE]);
  assert.equal(calibration.empiricalPrecision, 200 / 201);
  assert.equal(calibration.positiveCount, 200);
  assert.equal(calibration.negativeCount, 1);
  assert.equal(evaluateAutoMergeEligibility({ ...SCORE, calibration }).eligible, true);
  assert.equal(evaluateAutoMergeEligibility({ ...SCORE, calibration, adminEnabled: false }).eligible, false);
  assert.equal(evaluateAutoMergeEligibility({ ...SCORE, calibration, minSamples: 202 }).eligible, false);
  assert.equal(evaluateAutoMergeEligibility({ ...SCORE, calibration, hasCannotConstraint: true }).eligible, false);
  assert.equal(evaluateAutoMergeEligibility({
    ...SCORE, calibration, breakdown: [{ signal: 'co_participant_interaction', weight: -6 }],
  }).eligible, false);
  assert.equal(evaluateAutoMergeEligibility({
    ...SCORE, calibration, ruleScore: 11, breakdown: [{ signal: 'mid_zone_model_judge', weight: 2.5 }],
  }).eligible, false);

  for (const forged of [
    { empiricalPrecision: 1 },
    { empiricalPrecision: 1, sampleCount: 300, positiveCount: 299, negativeCount: 1 },
    { calibration: JSON.parse(JSON.stringify(calibration)) },
  ]) {
    assert.equal(evaluateAutoMergeEligibility({ ...SCORE, ...forged }).eligible, false);
  }
});

const HIGH_SCORE_ATTRS = [
  { type: 'phone', rawValue: '+8613800138000', source: 'directory' },
  { type: 'company', rawValue: 'Atlas', source: 'directory' },
];

test('P0-16 actual writes ignore supplied precision, fabricated calibration and system self-confirmations', async (t) => {
  const store = await tempStore(t);
  const a = await ingest(store, 'gate-a', { attrs: HIGH_SCORE_ATTRS });
  const b = await ingest(store, 'gate-b', { channel: 'wecom', attrs: HIGH_SCORE_ATTRS });
  const claimed = {
    ...AUTO_MERGE, empiricalPrecision: 1, sampleCount: 1000,
    evaluateEligibility: () => ({ eligible: true }),
    calibration: calibrateScoringWeights([...Array.from({ length: 200 }, () => POSITIVE), NEGATIVE]),
  };
  seedDecisions(store, 250, { actor: 'system:high_confidence_auto_merge' });
  assert.equal(calibrateScoringWeights(store).sampleCount, 0);
  assert.equal(recomputeIdentitySuggestions(store, { highConfidenceAutoMerge: claimed }).autoMergedCount, 0);
  assert.equal((await recomputeIdentitySuggestionsWithP2(store, { highConfidenceAutoMerge: claimed })).autoMergedCount, 0);
  assert.notEqual(personId(store, a), personId(store, b));

  seedDecisions(store);
  const calibration = calibrateScoringWeights(store);
  assert.equal(calibration.sampleCount, 201);
  assert.equal(calibration.negativeCount, 1);
  assert.equal(calibration.empiricalPrecision, 200 / 201);
  const highMinimum = { ...claimed, minSampleCount: 202 };
  assert.equal(recomputeIdentitySuggestions(store, { highConfidenceAutoMerge: highMinimum }).autoMergedCount, 0);
  const merged = await recomputeIdentitySuggestionsWithP2(store, { highConfidenceAutoMerge: AUTO_MERGE });
  assert.equal(merged.autoMergedCount, 1);
  assert.equal(personId(store, a), personId(store, b));
  assert.equal(calibrateScoringWeights(store).sampleCount, 201);
});

test('P0-16 a second same-round merge sees the first merge and every account in both groups', async (t) => {
  for (const conflict of ['email co-participants', 'group chat co-participants', 'cannot constraint']) {
    await t.test(conflict, async (t) => {
      const store = await tempStore(t);
      const a = await ingest(store, 'chain-a', { attrs: HIGH_SCORE_ATTRS });
      const b = await ingest(store, 'chain-b', { channel: 'wecom', attrs: HIGH_SCORE_ATTRS });
      const c = await ingest(store, 'chain-c', { channel: 'feishu', attrs: HIGH_SCORE_ATTRS });
      const chatId = conflict === 'group chat co-participants' ? 'separate-participants' : undefined;
      const aPeer = await ingest(store, 'chain-ap', {
        channel: chatId ? 'wecom' : 'email', displayName: 'Alex Rowan',
        metadata: chatId ? { chatId } : { to: [{ address: 'chain-cp@atlas.example' }] },
      });
      const cPeer = await ingest(store, 'chain-cp', {
        channel: chatId ? 'wecom' : 'email', displayName: 'Dana Linden', metadata: { chatId },
      });
      const aRoot = personId(store, a);
      const cRoot = personId(store, c);
      store.mergePeople({ targetPersonId: aRoot, sourcePersonId: personId(store, aPeer) });
      store.mergePeople({ targetPersonId: cRoot, sourcePersonId: personId(store, cPeer) });
      if (conflict === 'cannot constraint') {
        const [idA, idB] = [aPeer.identityId, cPeer.identityId].sort().reverse();
        store.db.prepare(
          "INSERT INTO link_constraint (identity_a, identity_b, type, source, created_at) VALUES (?, ?, 'cannot', 'user', ?)",
        ).run(idA, idB, NOW);
      }
      store.db.prepare("UPDATE person SET priority = 'high' WHERE id = ?").run(aRoot);
      seedDecisions(store);

      const result = recomputeIdentitySuggestions(store, { highConfidenceAutoMerge: AUTO_MERGE });
      assert.equal(result.autoMergedCount, 1);
      assert.equal(personId(store, a), personId(store, b));
      assert.equal(personId(store, a), personId(store, aPeer));
      assert.equal(personId(store, c), personId(store, cPeer));
      assert.notEqual(personId(store, a), personId(store, c));
    });
  }
});

test('P0-16 rescores current profiles before writing a previously high-scoring pair', async (t) => {
  const store = await tempStore(t);
  const a = await ingest(store, 'stale-score-a', { attrs: HIGH_SCORE_ATTRS });
  const b = await ingest(store, 'stale-score-b', { channel: 'wecom', attrs: HIGH_SCORE_ATTRS });
  seedDecisions(store);
  let probedScore;
  const result = recomputeIdentitySuggestions(store, {
    highConfidenceAutoMerge: AUTO_MERGE,
    midZoneRange: { min: 0, max: 30 },
    midZoneJudge({ scored }) {
      probedScore = scored.score;
      store.db.prepare("DELETE FROM identity_attr WHERE identity_id = ? AND type = 'phone'").run(b.identityId);
      return null;
    },
  });
  assert.ok(probedScore >= 12);
  assert.equal(result.autoMergedCount, 0);
  assert.notEqual(personId(store, a), personId(store, b));
});

test('P0-16 reevaluates continuity after revocation during model evaluation', async (t) => {
  const store = await tempStore(t);
  const text = 'heliotrope merger framework';
  const attrs = [HIGH_SCORE_ATTRS[0]];
  const a = await ingest(store, 'continuity-a', { channel: 'wecom', text, attrs });
  const b = await ingest(store, 'continuity-b', { channel: 'feishu', text, attrs });
  seedDecisions(store);
  const provider = spyProvider(() => {
    setConnectionStatus(store, a, 'revoked');
    return UNKNOWN;
  });
  const result = await recomputeIdentitySuggestionsWithP2(store, {
    highConfidenceAutoMerge: AUTO_MERGE, midZoneRange: { min: 3, max: 15 }, provider,
  });
  assert.equal(provider.requests.length, 1);
  assert.equal(provider.requests[0].context.baseScore, 13);
  assert.equal(result.autoMergedCount, 0);
  assert.notEqual(personId(store, a), personId(store, b));
});

test('P0-16 a score lift grounded in model evidence can create a suggestion only', async (t) => {
  const store = await tempStore(t);
  const attrs = [HIGH_SCORE_ATTRS[1]];
  const a = await ingest(store, 'model-lift-a', { attrs });
  const b = await ingest(store, 'model-lift-b', { channel: 'wecom', attrs });
  seedDecisions(store);
  const provider = spyProvider(({ evidence }) => ({
    ...UNKNOWN,
    verdict: 'same',
    supporting: [{ kind: 'attribute', identityId: evidence.identityA.id, attrType: 'name', ref: evidence.identityA.displayName }],
  }));
  const result = await recomputeIdentitySuggestionsWithP2(store, {
    provider, highConfidenceAutoMerge: { ...AUTO_MERGE, minAutoMergeScore: 7 },
  });
  assert.equal(result.autoMergedCount, 0);
  assert.equal(result.suggestions[0].evidence.ruleScore, 6);
  assert.equal(result.suggestions[0].score, 7.5);
  assert.notEqual(personId(store, a), personId(store, b));
});

test('P0-16 a write error rolls back links, person redirects and the merge event together', async (t) => {
  const store = await tempStore(t);
  const a = await ingest(store, 'atomic-a', { attrs: HIGH_SCORE_ATTRS });
  const b = await ingest(store, 'atomic-b', { channel: 'wecom', attrs: HIGH_SCORE_ATTRS });
  seedDecisions(store);
  const aRoot = personId(store, a);
  const bRoot = personId(store, b);
  store.db.exec(`CREATE TEMP TRIGGER abort_merge BEFORE INSERT ON identity_event
    WHEN NEW.actor = 'system:high_confidence_auto_merge'
    BEGIN SELECT RAISE(ABORT, 'test_merge_abort'); END`);
  assert.throws(() => recomputeIdentitySuggestions(store, { highConfidenceAutoMerge: AUTO_MERGE }), /test_merge_abort/);
  assert.equal(personId(store, a), aRoot);
  assert.equal(personId(store, b), bRoot);
  store.db.exec('DROP TRIGGER abort_merge');
  assert.equal(recomputeIdentitySuggestions(store, { highConfidenceAutoMerge: AUTO_MERGE }).autoMergedCount, 1);
});
