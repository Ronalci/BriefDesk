import { DEFAULT_KEY_VERSION } from './credentials.mjs';
import { openDatabase } from './schema.mjs';
import { createBriefsModule } from './store/briefs.mjs';
import { createConnectionsModule } from './store/connections.mjs';
import { createDraftsModule } from './store/drafts.mjs';
import { classifyInitialKind, createIdentityModule, normalizeNativeId } from './store/identity.mjs';
import { createIngestionModule } from './store/ingestion.mjs';
import { createJudgmentModule } from './store/judgment.mjs';
import { createNotificationsModule } from './store/notifications.mjs';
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

  function getStats() {
    const journalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode;
    const counts = {
      connections: db.prepare('SELECT COUNT(*) AS c FROM connection').get().c,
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
      jobsPending: db.prepare(`SELECT COUNT(*) AS c FROM job_queue WHERE status = 'pending'`).get().c,
      jobsLeased: db.prepare(`SELECT COUNT(*) AS c FROM job_queue WHERE status = 'leased'`).get().c,
      jobsCompleted: db.prepare(`SELECT COUNT(*) AS c FROM job_queue WHERE status = 'completed'`).get().c,
      modelPreflights: db.prepare('SELECT COUNT(*) AS c FROM model_preflight_log').get().c,
    };
    return { journalMode, counts };
  }

  function close() {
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
    saveConnectionCredential: connections.saveConnectionCredential,
    loadConnectionCredential: connections.loadConnectionCredential,
    getCredentialMetadata: connections.getCredentialMetadata,
    markCredentialStatus: connections.markCredentialStatus,
    upsertConnectionConfig: connections.upsertConnectionConfig,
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
    getStats,
    close,
  };
}
