import { DEFAULT_KEY_VERSION } from './credentials.mjs';
import { queryAuditTrail, recordAuditEvent } from './audit.mjs';
import { openDatabase } from './schema.mjs';
import { createBriefsModule } from './store/briefs.mjs';
import { createConnectionsModule } from './store/connections.mjs';
import { createDraftsModule } from './store/drafts.mjs';
import { classifyInitialKind, createIdentityModule, normalizeNativeId } from './store/identity.mjs';
import { createIngestionModule } from './store/ingestion.mjs';
import { createJudgmentModule } from './store/judgment.mjs';
import { createNotificationsModule } from './store/notifications.mjs';
import { createRelationsModule } from './store/relations.mjs';
import { createSessionsModule } from './store/sessions.mjs';
import { createTimelineModule } from './store/timeline.mjs';

export { classifyInitialKind, normalizeNativeId };

export function createStore({
  dbPath,
  vaultDir,
  masterKey = null,
  keyFilePath = null,
  keyVersion = DEFAULT_KEY_VERSION,
} = {}) {
  const db = openDatabase(dbPath);

  const identity = createIdentityModule({ db });
  const ingestion = createIngestionModule({ db, vaultDir, identity });
  const briefs = createBriefsModule({ db, identity });
  const drafts = createDraftsModule({ db });
  const timeline = createTimelineModule({ db, vaultDir, identity, drafts });
  const judgment = createJudgmentModule({ db, vaultDir, identity });
  const connections = createConnectionsModule({ db, dbPath, masterKey, keyFilePath, keyVersion });
  const sessions = createSessionsModule({ db });
  const notifications = createNotificationsModule({ db });
  const relations = createRelationsModule({ db, identity });

  function getStats() {
    const journalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode;
    const jobCounts = db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'leased' THEN 1 ELSE 0 END) AS leased,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed
      FROM job_queue
    `).get();
    const counts = {
      connections: db.prepare("SELECT COUNT(*) AS c FROM connection WHERE status != 'deleted'").get().c,
      credentials: db.prepare('SELECT COUNT(*) AS c FROM credential').get().c,
      sourceVersions: db.prepare('SELECT COUNT(*) AS c FROM source_version').get().c,
      identities: db.prepare('SELECT COUNT(*) AS c FROM identity').get().c,
      people: db.prepare('SELECT COUNT(*) AS c FROM person WHERE merged_into IS NULL').get().c,
      identitySuggestions: db.prepare(
        `SELECT COUNT(*) AS c FROM identity_link il
         JOIN person p ON p.id = il.person_id
         WHERE il.status = 'suggested' AND p.merged_into IS NULL`,
      ).get().c,
      workItems: db.prepare('SELECT COUNT(*) AS c FROM work_item').get().c,
      judgmentRuns: db.prepare('SELECT COUNT(*) AS c FROM judgment_run').get().c,
      decisions: db.prepare('SELECT COUNT(*) AS c FROM decision').get().c,
      drafts: db.prepare('SELECT COUNT(*) AS c FROM work_item_draft').get().c,
      notifications: db.prepare('SELECT COUNT(*) AS c FROM notification_delivery').get().c,
      activeSessions: db.prepare(`SELECT COUNT(*) AS c FROM device_session WHERE status = 'active'`).get().c,
      jobsPending: jobCounts?.pending || 0,
      jobsLeased: jobCounts?.leased || 0,
      jobsCompleted: jobCounts?.completed || 0,
      modelPreflights: db.prepare('SELECT COUNT(*) AS c FROM model_preflight_log').get().c,
    };
    return { journalMode, counts };
  }

  function close() {
    try {
      db.exec('PRAGMA optimize;');
    } catch {
      // ignore if db is read-only or already closing
    }
    db.close();
  }

  return {
    db,
    vaultDir,
    ingestSources: ingestion.ingestSources,
    enqueueJob: ingestion.enqueueJob,
    claimNextJob: ingestion.claimNextJob,
    renewJobLease: ingestion.renewJobLease,
    completeJob: ingestion.completeJob,
    completeJobTx: ingestion.completeJobTx,
    failJob: ingestion.failJob,
    resolvePersonId: identity.resolvePersonId,
    getPerson: identity.getPerson,
    getPersonTimeline: timeline.getPersonTimeline,
    listPeople: identity.listPeople,
    setPersonSelf: identity.setPersonSelf,
    setPersonTier: identity.setPersonTier,
    updatePersonProfile: relations.updatePersonProfile,
    listPersonAffiliations: relations.listPersonAffiliations,
    addAffiliation: relations.addAffiliation,
    updateAffiliation: relations.updateAffiliation,
    deleteAffiliation: relations.deleteAffiliation,
    getPersonRelations: relations.getPersonRelations,
    upsertPersonRelation: relations.upsertPersonRelation,
    updatePersonRelationStatus: relations.updatePersonRelationStatus,
    deletePersonRelation: relations.deletePersonRelation,
    listOrganizations: relations.listOrganizations,
    listProjects: relations.listProjects,
    createProject: relations.createProject,
    linkPersonProject: relations.linkPersonProject,
    unlinkPersonProject: relations.unlinkPersonProject,
    suggestIdentityLink: identity.suggestIdentityLink,
    listIdentitySuggestions: identity.listIdentitySuggestions,
    mergePeople: identity.mergePeople,
    splitIdentityFromPerson: identity.splitIdentityFromPerson,
    decideIdentitySuggestion: identity.decideIdentitySuggestion,
    setIdentityKind: identity.setIdentityKind,
    upsertWorkItem: briefs.upsertWorkItem,
    upsertWorkItemTx: briefs.upsertWorkItemTx,
    listBriefItems: briefs.listBriefItems,
    queryBrief: briefs.queryBrief,
    updateWorkItemPeople: briefs.updateWorkItemPeople,
    updateWorkItemProject: briefs.updateWorkItemProject,
    updateSourceProject: briefs.updateSourceProject,
    splitSourceFromWorkItem: briefs.splitSourceFromWorkItem,
    moveSourceBetweenWorkItems: briefs.moveSourceBetweenWorkItems,
    getWorkItemWithEvidence: timeline.getWorkItemWithEvidence,
    getWorkItemDraft: drafts.getWorkItemDraft,
    saveWorkItemDraft: drafts.saveWorkItemDraft,
    recordJudgmentRun: judgment.recordJudgmentRun,
    recordJudgmentRunTx: judgment.recordJudgmentRunTx,
    listJudgmentRuns: judgment.listJudgmentRuns,
    replayWorkItem: judgment.replayWorkItem,
    recordDecision: briefs.recordDecision,
    loadSourceVersionsForPersonOrIds: timeline.loadSourceVersionsForPersonOrIds,
    getSyncCursor: connections.getSyncCursor,
    setSyncCursor: connections.setSyncCursor,
    updateConnectionStatus: connections.updateConnectionStatus,
    getSyncSettings: connections.getSyncSettings,
    saveSyncSettings: connections.saveSyncSettings,
    recordWorkerHeartbeat: connections.recordWorkerHeartbeat,
    clearWorkerHeartbeat: connections.clearWorkerHeartbeat,
    getWorkerStatus: connections.getWorkerStatus,
    getModelSettings: connections.getModelSettings,
    saveModelSettings: connections.saveModelSettings,
    resolveConfiguredProviders: connections.resolveConfiguredProviders,
    buildTestProvider: connections.buildTestProvider,
    updateConnectionSchedule: connections.updateConnectionSchedule,
    updateConnectionDetails: connections.updateConnectionDetails,
    revokeConnection: connections.revokeConnection,
    deleteConnection: connections.deleteConnection,
    saveConnectionCredential: connections.saveConnectionCredential,
    loadConnectionCredential: connections.loadConnectionCredential,
    getCredentialMetadata: connections.getCredentialMetadata,
    markCredentialStatus: connections.markCredentialStatus,
    upsertConnectionConfig: connections.upsertConnectionConfig,
    rememberConversationName: connections.rememberConversationName,
    listConnectionMetadata: connections.listConnectionMetadata,
    recordModelPreflight: connections.recordModelPreflight,
    listModelPreflights: connections.listModelPreflights,
    getLatestModelPreflight: connections.getLatestModelPreflight,
    retractSource: connections.retractSource,
    findEmailCluesByMessageId: connections.findEmailCluesByMessageId,
    listConnections: connections.listConnections,
    createPairingCode: sessions.createPairingCode,
    exchangePairingCode: sessions.exchangePairingCode,
    verifySessionToken: sessions.verifySessionToken,
    listDeviceSessions: sessions.listDeviceSessions,
    revokeDeviceSession: sessions.revokeDeviceSession,
    getNotificationByKey: notifications.getNotificationByKey,
    getNotificationById: notifications.getNotificationById,
    listNotifications: notifications.listNotifications,
    prepareNotificationDelivery: notifications.prepareNotificationDelivery,
    beginNotificationAttempt: notifications.beginNotificationAttempt,
    finalizeNotificationDelivery: notifications.finalizeNotificationDelivery,
    recordAuditEvent: (opts) => recordAuditEvent(db, opts),
    queryAuditTrail: (opts) => queryAuditTrail(db, opts),
    getStats,
    close,
  };
}
