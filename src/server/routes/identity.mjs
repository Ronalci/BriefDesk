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
    const tier = q.tier || null;
    return {
      ok: true,
      people: store.listPeople({ limit, includeMerged, tier }),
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
      relationGraph: details.relationGraph,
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
      relationGraph: details.relationGraph,
      sourceNotices: details.sourceNotices,
    };
  });

  const handleSetTier = async (request, reply) => {
    const body = request.body || {};
    const actor = request.auth?.type === 'session' ? request.auth.session.deviceName : (body.decidedBy || 'user');
    try {
      const res = store.setPersonTier({
        personId: request.params.id,
        tier: body.tier,
        decidedBy: actor,
      });
      store.recordAuditEvent?.({
        category: 'config',
        action: 'person_tier_updated',
        severity: 'info',
        actor,
        targetType: 'person',
        targetId: res.personId,
        summary: `已将联系人「${res.displayName}」分级由 ${res.fromTier} 调整为 ${res.tier}`,
        details: { fromTier: res.fromTier, toTier: res.tier },
      });
      return reply.code(200).send(res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return reply.code(msg === 'person_not_found' ? 404 : 400).send({ ok: false, error: msg });
    }
  };
  app.patch('/api/v1/people/:id/tier', handleSetTier);
  app.post('/api/v1/people/:id/tier', handleSetTier);

  app.put('/api/v1/people/:id/profile', async (request, reply) => {
    const body = request.body || {};
    const actor = request.auth?.type === 'session' ? request.auth.session.deviceName : 'user';
    try {
      const res = store.updatePersonProfile({
        personId: request.params.id,
        profile: body.profile && typeof body.profile === 'object' ? body.profile : body,
      });
      store.recordAuditEvent?.({
        category: 'config',
        action: 'person_profile_updated',
        severity: 'info',
        actor,
        targetType: 'person',
        targetId: res.personId,
        summary: `已更新联系人资料（${res.personId}）`,
      });
      return reply.code(200).send(res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return reply.code(msg === 'person_not_found' ? 404 : 400).send({ ok: false, error: msg });
    }
  });

  app.post('/api/v1/people/:id/affiliations', async (request, reply) => {
    const body = request.body || {};
    try {
      const res = store.addAffiliation({
        personId: request.params.id,
        companyName: body.companyName ?? body.company ?? '',
        organizationId: body.organizationId || null,
        title: body.title ?? null,
        department: body.department ?? null,
        validFrom: body.validFrom ?? body.since ?? null,
        validTo: body.validTo ?? body.until ?? null,
        isPrimary: Boolean(body.isPrimary),
        source: 'user',
      });
      return reply.code(201).send(res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg === 'person_not_found' || msg === 'organization_not_found' ? 404 : 400;
      return reply.code(status).send({ ok: false, error: msg });
    }
  });

  app.patch('/api/v1/people/:id/affiliations/:affId', async (request, reply) => {
    const body = request.body || {};
    try {
      const params = {
        personId: request.params.id,
        affiliationId: request.params.affId,
      };
      if (Object.hasOwn(body, 'companyName') || Object.hasOwn(body, 'company')) {
        params.companyName = body.companyName ?? body.company;
      }
      if (Object.hasOwn(body, 'organizationId')) params.organizationId = body.organizationId;
      if (Object.hasOwn(body, 'title')) params.title = body.title;
      if (Object.hasOwn(body, 'department')) params.department = body.department;
      if (Object.hasOwn(body, 'validFrom') || Object.hasOwn(body, 'since')) {
        params.validFrom = body.validFrom ?? body.since;
      }
      if (Object.hasOwn(body, 'validTo') || Object.hasOwn(body, 'until')) {
        params.validTo = body.validTo ?? body.until;
      }
      if (Object.hasOwn(body, 'isPrimary')) params.isPrimary = Boolean(body.isPrimary);
      const res = store.updateAffiliation(params);
      return reply.code(200).send(res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg.endsWith('_not_found') ? 404 : 400;
      return reply.code(status).send({ ok: false, error: msg });
    }
  });

  app.delete('/api/v1/people/:id/affiliations/:affId', async (request, reply) => {
    try {
      const res = store.deleteAffiliation({
        personId: request.params.id,
        affiliationId: request.params.affId,
      });
      return reply.code(200).send(res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return reply.code(msg.endsWith('_not_found') ? 404 : 400).send({ ok: false, error: msg });
    }
  });

  app.get('/api/v1/people/:id/relations', async (request, reply) => {
    const relationGraph = store.getPersonRelations(request.params.id);
    if (!relationGraph) return reply.code(404).send({ ok: false, error: 'person_not_found' });
    return { ok: true, relationGraph };
  });

  app.post('/api/v1/people/:id/relations', async (request, reply) => {
    const body = request.body || {};
    const actor = request.auth?.type === 'session' ? request.auth.session.deviceName : 'user';
    try {
      const fromPersonId = body.direction === 'incoming'
        ? (body.targetPersonId || body.otherPersonId || body.fromPersonId)
        : (body.fromPersonId || request.params.id);
      const toPersonId = body.direction === 'incoming'
        ? (body.toPersonId || request.params.id)
        : (body.targetPersonId || body.otherPersonId || body.toPersonId);
      const res = store.upsertPersonRelation({
        fromPersonId,
        toPersonId,
        relationType: body.relationType,
        status: body.status || 'confirmed',
        source: 'user',
        evidenceSourceVersionId: body.evidenceSourceVersionId || null,
        note: body.note || '',
      });
      store.recordAuditEvent?.({
        category: 'config',
        action: 'person_relation_saved',
        severity: 'info',
        actor,
        targetType: 'person',
        targetId: request.params.id,
        summary: `已更新联系人关系（${res.relation.relationType}: ${res.relation.fromPersonId} → ${res.relation.toPersonId}）`,
        details: res.relation,
      });
      const graph = store.getPersonRelations(request.params.id);
      return reply.code(200).send({ ...res, relationGraph: graph });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return reply.code(msg === 'person_not_found' ? 404 : 400).send({ ok: false, error: msg });
    }
  });

  app.patch('/api/v1/people/:id/relations/:relId', async (request, reply) => {
    const body = request.body || {};
    try {
      const res = store.updatePersonRelationStatus({
        relationId: request.params.relId,
        status: body.status,
        note: body.note,
      });
      const graph = store.getPersonRelations(request.params.id);
      return reply.code(200).send({ ...res, relationGraph: graph });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return reply.code(msg === 'relation_not_found' ? 404 : 400).send({ ok: false, error: msg });
    }
  });

  app.delete('/api/v1/people/:id/relations/:relId', async (request, reply) => {
    try {
      const res = store.deletePersonRelation({
        personId: request.params.id,
        relationId: request.params.relId,
      });
      const graph = store.getPersonRelations(request.params.id);
      return reply.code(200).send({ ...res, relationGraph: graph });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return reply.code(msg === 'relation_not_found' ? 404 : 400).send({ ok: false, error: msg });
    }
  });

  app.get('/api/v1/organizations', async () => {
    return { ok: true, organizations: store.listOrganizations() };
  });

  app.get('/api/v1/projects', async () => {
    return { ok: true, projects: store.listProjects() };
  });

  app.post('/api/v1/projects', async (request, reply) => {
    const body = request.body || {};
    const actor = request.auth?.type === 'session' ? request.auth.session.deviceName : 'user';
    try {
      const res = store.createProject({
        name: body.name,
        organizationId: body.organizationId || null,
        organizationName: body.organizationName || '',
      });
      store.recordAuditEvent?.({
        category: 'config',
        action: 'project_created',
        severity: 'info',
        actor,
        targetType: 'project',
        targetId: res.project.id,
        summary: `已${res.created ? '新建' : '匹配已有'}项目「${res.project.name}」`,
        details: res.project,
      });
      return reply.code(res.created ? 201 : 200).send(res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return reply.code(msg.endsWith('_not_found') ? 404 : 400).send({ ok: false, error: msg });
    }
  });

  app.post('/api/v1/people/:id/projects', async (request, reply) => {
    const body = request.body || {};
    const actor = request.auth?.type === 'session' ? request.auth.session.deviceName : 'user';
    try {
      const res = store.linkPersonProject({
        personId: request.params.id,
        projectId: body.projectId || null,
        projectName: body.projectName || '',
        role: body.role || '',
        decidedBy: actor,
      });
      store.recordAuditEvent?.({
        category: 'config',
        action: 'person_project_linked',
        severity: 'info',
        actor,
        targetType: 'person',
        targetId: request.params.id,
        summary: `已手工将联系人关联到项目「${res.project.name}」`,
        details: res,
      });
      return reply.code(200).send(res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return reply.code(msg.endsWith('_not_found') ? 404 : 400).send({ ok: false, error: msg });
    }
  });

  app.delete('/api/v1/people/:id/projects/:projectId', async (request, reply) => {
    const actor = request.auth?.type === 'session' ? request.auth.session.deviceName : 'user';
    try {
      const res = store.unlinkPersonProject({
        personId: request.params.id,
        projectId: request.params.projectId,
        decidedBy: actor,
      });
      store.recordAuditEvent?.({
        category: 'config',
        action: 'person_project_unlinked',
        severity: 'info',
        actor,
        targetType: 'person',
        targetId: request.params.id,
        summary: `已移除联系人与项目 ${request.params.projectId} 的关联（${res.mode}）`,
        details: res,
      });
      return reply.code(200).send(res);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return reply.code(msg.endsWith('_not_found') ? 404 : 400).send({ ok: false, error: msg });
    }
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
