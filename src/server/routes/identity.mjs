import { readEvidenceFile } from '../../db/vault.mjs';
import { computeColdStartContacts, recomputeIdentitySuggestions } from '../../identity/matcher.mjs';
import {
  calibrateScoringWeights,
  extractEmailSignatureAttributes,
  recomputeIdentitySuggestionsWithP2,
} from '../../identity/p2-assist.mjs';

export function registerIdentityRoutes(app, { store, provider }) {
  // ── Cross-Channel Identity & Customer Timeline Endpoints ──────────────────
  app.get('/api/v1/people', async (request) => {
    const q = request.query || {};
    const limit = q.limit ? Number(q.limit) : 100;
    const includeMerged = q.includeMerged === 'true' || q.includeMerged === '1';
    return {
      ok: true,
      people: store.listPeople({ limit, includeMerged }),
    };
  });

  app.get('/api/v1/people/:id', async (request, reply) => {
    const details = await store.getPersonTimeline(request.params.id);
    if (!details) return reply.code(404).send({ ok: false, error: 'person_not_found' });
    return {
      ok: true,
      person: details.person,
      timeline: details.timeline,
      projects: details.projects,
      workItems: details.workItems,
      relatedPeople: details.relatedPeople,
      sourceNotices: details.sourceNotices,
    };
  });

  app.get('/api/v1/people/:id/timeline', async (request, reply) => {
    const details = await store.getPersonTimeline(request.params.id);
    if (!details) return reply.code(404).send({ ok: false, error: 'person_not_found' });
    return {
      ok: true,
      personId: details.person.id,
      redirectedFrom: details.person.redirectedFrom,
      person: details.person,
      timeline: details.timeline,
      projects: details.projects,
      workItems: details.workItems,
      relatedPeople: details.relatedPeople,
      sourceNotices: details.sourceNotices,
    };
  });

  app.post('/api/v1/people/:id/self', async (request, reply) => {
    const body = request.body || {};
    try {
      const res = store.setPersonSelf({
        personId: request.params.id,
        isSelf: body.isSelf !== undefined ? Boolean(body.isSelf) : true,
        decidedBy: body.decidedBy || 'user',
      });
      return reply.code(200).send(res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return reply.code(msg === 'person_not_found' ? 404 : 400).send({ ok: false, error: msg });
    }
  });

  app.get('/api/v1/identity-suggestions', async (request) => {
    const q = request.query || {};
    const limit = q.limit != null ? Number(q.limit) : null;
    const weeklyCap = q.weeklyCap != null ? Number(q.weeklyCap) : null;
    return { ok: true, suggestions: store.listIdentitySuggestions({ limit, weeklyCap }) };
  });

  app.post('/api/v1/identity-suggestions/recompute', async (request) => {
    const body = request.body || {};
    const weeklyCap = body.weeklyCap !== undefined ? body.weeklyCap : 5;
    const minScore = body.minScore !== undefined ? Number(body.minScore) : 6;
    const days = body.days !== undefined ? Number(body.days) : 90;
    const coldStartLimit = body.coldStartLimit !== undefined ? Number(body.coldStartLimit) : 20;

    const recomputeResult = recomputeIdentitySuggestions(store, {
      weeklyCap,
      minScore,
      pinyinMap: body.pinyinMap || null,
    });
    const coldStartContacts = computeColdStartContacts(store, {
      days,
      limit: coldStartLimit,
    });

    return {
      ...recomputeResult,
      coldStartContacts,
    };
  });

  app.post('/api/v1/identity-suggestions/:id/decision', async (request, reply) => {
    const body = request.body || {};
    const idempotencyKey = request.headers['idempotency-key'] || body.idempotencyKey || null;
    try {
      const res = store.decideIdentitySuggestion({
        identityId: request.params.id,
        personId: body.personId,
        decision: body.decision,
        decidedBy: body.decidedBy || 'user',
        idempotencyKey,
      });
      return reply.code(res.ok === false ? 409 : 200).send(res);
    } catch (error) {
      return reply.code(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/v1/people/:id/merge', async (request, reply) => {
    const body = request.body || {};
    const idempotencyKey = request.headers['idempotency-key'] || body.idempotencyKey || null;
    if (!body.sourcePersonId) return reply.code(400).send({ ok: false, error: 'sourcePersonId_required' });
    try {
      const res = store.mergePeople({
        targetPersonId: request.params.id,
        sourcePersonId: body.sourcePersonId,
        decidedBy: body.decidedBy || 'user',
        reason: body.reason || '',
        idempotencyKey,
      });
      return reply.code(res.ok === false ? 409 : 200).send(res);
    } catch (error) {
      return reply.code(404).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/v1/people/:id/split', async (request, reply) => {
    const body = request.body || {};
    const idempotencyKey = request.headers['idempotency-key'] || body.idempotencyKey || null;
    if (!body.identityId) return reply.code(400).send({ ok: false, error: 'identityId_required' });
    try {
      const res = store.splitIdentityFromPerson({
        personId: request.params.id,
        identityId: body.identityId,
        decidedBy: body.decidedBy || 'user',
        reason: body.reason || '',
        idempotencyKey,
      });
      return reply.code(200).send(res);
    } catch (error) {
      return reply.code(400).send({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/v1/identities/:id/kind', async (request, reply) => {
    const body = request.body || {};
    try {
      const res = store.setIdentityKind({
        identityId: request.params.id,
        kind: body.kind,
        decidedBy: body.decidedBy || 'user',
      });
      return reply.code(200).send(res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return reply.code(msg === 'identity_not_found' ? 404 : 400).send({ ok: false, error: msg });
    }
  });

  // ── Identity P2 Assisted Resolution Endpoints ─────────────────────────────
  app.post('/api/v1/identity/p2/extract-signature', async (request, reply) => {
    const body = request.body || {};
    const sourceVersionId = body.sourceVersionId || null;

    let svRow = null;
    if (sourceVersionId) {
      svRow = store.db.prepare('SELECT * FROM source_version WHERE id = ?').get(sourceVersionId);
      if (!svRow) {
        return reply.code(404).send({ ok: false, error: 'source_version_not_found' });
      }
    }

    const effectiveIdentityId = body.identityId || svRow?.sender_identity_id || null;
    if (effectiveIdentityId) {
      const ident = store.db.prepare('SELECT id FROM identity WHERE id = ?').get(effectiveIdentityId);
      if (!ident) {
        return reply.code(404).send({ ok: false, error: 'identity_not_found' });
      }
    }

    let emailBody = typeof body.body === 'string' ? body.body : '';
    if (!emailBody && svRow) {
      try {
        const evidence = await readEvidenceFile(store.vaultDir, svRow.file_path, svRow.content_hash);
        emailBody = typeof evidence?.text === 'string' ? evidence.text : '';
      } catch (error) {
        return reply.code(400).send({
          ok: false,
          error: 'source_evidence_unreadable',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (!sourceVersionId && !emailBody) {
      return reply.code(400).send({ ok: false, error: 'sourceVersionId_or_body_required' });
    }

    try {
      const result = await extractEmailSignatureAttributes({
        body: emailBody,
        source: svRow || null,
        sourceId: svRow?.id || sourceVersionId || null,
        allowedScope: svRow?.allowed_scope || body.allowedScope || null,
        connectionId: svRow?.connection_id || body.connectionId || null,
        channel: svRow?.channel || body.channel || 'email',
        outboundApproved: body.outboundApproved,
        outboundPolicy: body.outboundPolicy ?? null,
        approvedSourceIds: body.approvedSourceIds || null,
        approvedScopes: body.approvedScopes || null,
        approvedConnectionIds: body.approvedConnectionIds || null,
        approvedChannels: body.approvedChannels || null,
        provider: body.useModel === false ? null : provider,
        mockHints: body.mockHints || null,
        store,
        identityId: effectiveIdentityId,
        evidenceVersion: svRow?.version ?? body.evidenceVersion ?? 1,
        observedAt: svRow?.occurred_at || body.observedAt || new Date().toISOString(),
        persist: body.persist !== undefined ? Boolean(body.persist) : true,
      });

      return reply.code(200).send({
        ...result,
        identityId: effectiveIdentityId,
        sourceVersionId: svRow?.id || sourceVersionId || null,
      });
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post('/api/v1/identity/p2/recompute', async (request, reply) => {
    const body = request.body || {};
    const parsedNowMs = body.nowMs !== undefined && body.nowMs !== null ? Number(body.nowMs) : Date.now();
    if (!Number.isFinite(parsedNowMs)) {
      return reply.code(400).send({ ok: false, error: 'invalid_now_ms' });
    }

    const enableWeightCalibration = Boolean(body.useCalibratedWeights ?? body.enableWeightCalibration ?? false);
    const adminEnableAutoMerge = Boolean(body.adminEnableAutoMerge ?? body.highConfidenceAutoMerge?.adminEnabled ?? false);
    const calibrationOptions =
      body.calibrationOptions && typeof body.calibrationOptions === 'object' ? body.calibrationOptions : {};

    const outboundPolicy =
      body.outboundPolicy !== undefined
        ? body.outboundPolicy
        : {
            outboundApproved: body.outboundApproved,
            approvedSourceIds: body.outboundApprovedSourceIds ?? body.approvedSourceIds ?? null,
            approvedScopes: body.outboundApprovedScopes ?? body.approvedScopes ?? null,
            approvedConnectionIds: body.outboundApprovedConnectionIds ?? body.approvedConnectionIds ?? null,
            approvedChannels: body.outboundApprovedChannels ?? body.approvedChannels ?? null,
          };

    let highConfidenceAutoMerge = null;
    if (body.highConfidenceAutoMerge && typeof body.highConfidenceAutoMerge === 'object') {
      highConfidenceAutoMerge = { ...body.highConfidenceAutoMerge };
    } else if (adminEnableAutoMerge) {
      highConfidenceAutoMerge = {
        adminEnabled: true,
        ...(body.minAutoMergeScore !== undefined ? { minAutoMergeScore: Number(body.minAutoMergeScore) } : {}),
        ...(body.minPrecision !== undefined ? { minPrecision: Number(body.minPrecision) } : {}),
        ...(body.minSampleCount !== undefined ? { minSampleCount: Number(body.minSampleCount) } : {}),
      };
    }

    if (highConfidenceAutoMerge?.adminEnabled === true && !enableWeightCalibration) {
      const calStats = calibrateScoringWeights(store, calibrationOptions);
      if (highConfidenceAutoMerge.empiricalPrecision === undefined) {
        highConfidenceAutoMerge.empiricalPrecision = calStats.empiricalPrecision;
      }
      if (highConfidenceAutoMerge.sampleCount === undefined) {
        highConfidenceAutoMerge.sampleCount = calStats.sampleCount;
      }
    }

    try {
      const result = await recomputeIdentitySuggestionsWithP2(store, {
        weeklyCap: body.weeklyCap !== undefined ? Number(body.weeklyCap) : 5,
        minScore: body.minScore !== undefined ? Number(body.minScore) : 6,
        pinyinMap: body.pinyinMap || null,
        nowMs: parsedNowMs,
        windowDays: body.windowDays !== undefined ? Number(body.windowDays) : 14,
        enableContentContinuity: body.enableContentContinuity !== undefined ? Boolean(body.enableContentContinuity) : true,
        enableWeightCalibration,
        calibrationOptions,
        provider: body.useModel === false ? null : provider,
        outboundPolicy,
        ...(body.midZoneRange ? { midZoneRange: body.midZoneRange } : {}),
        highConfidenceAutoMerge,
      });

      return reply.code(200).send({
        ok: true,
        ...result,
      });
    } catch (error) {
      return reply.code(400).send({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.get('/api/v1/identity/p2/calibration', async (request, reply) => {
    const q = request.query || {};
    const minSamples = q.minSamples !== undefined ? Number(q.minSamples) : 50;
    const minPrecision = q.minPrecision !== undefined ? Number(q.minPrecision) : 0.995;
    if (!Number.isSafeInteger(minSamples) || minSamples < 1) {
      return reply.code(400).send({ ok: false, error: 'invalid_min_samples' });
    }
    if (!Number.isFinite(minPrecision) || minPrecision < 0 || minPrecision > 1) {
      return reply.code(400).send({ ok: false, error: 'invalid_min_precision' });
    }

    const calibration = calibrateScoringWeights(store, { minSamples });
    const eligibleForAutoMerge = Boolean(
      calibration.sampleCount >= minSamples && calibration.empiricalPrecision >= minPrecision,
    );

    return reply.code(200).send({
      ok: true,
      ...calibration,
      minPrecision,
      eligibleForAutoMerge,
    });
  });
}
