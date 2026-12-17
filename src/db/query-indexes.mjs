export const CORE_QUERY_INDEX_NAMES = Object.freeze([
  'idx_identity_link_person_status',
  'idx_source_version_sender_active',
  'idx_source_version_project_active',
  'idx_work_item_person_updated',
  'idx_work_item_project',
]);

export const EXTENDED_QUERY_INDEX_NAMES = Object.freeze([
  'idx_identity_attr_lookup',
  'idx_evidence_source_work_item',
  'idx_decision_work_item_created',
  'idx_affiliation_person_valid',
  'idx_identity_link_suggested',
  'idx_job_queue_pending_claim',
  'idx_job_queue_leased_claim',
  'idx_notification_delivery_status_created',
  'idx_person_merged_into',
  'idx_judgment_run_created',
]);

export function ensureQueryIndexes(db) {
  db.exec(`
    -- Cover identity and source enrichment for person lists and timelines.
    CREATE INDEX IF NOT EXISTS idx_identity_link_person_status
      ON identity_link(person_id, status, identity_id);

    CREATE INDEX IF NOT EXISTS idx_source_version_sender_active
      ON source_version(sender_identity_id, retracted, occurred_at DESC);

    -- Cover project timeline lookups and related-person discovery.
    CREATE INDEX IF NOT EXISTS idx_source_version_project_active
      ON source_version(project_id, retracted, sender_identity_id);

    CREATE INDEX IF NOT EXISTS idx_work_item_person_updated
      ON work_item(person_id, updated_at DESC, id ASC);

    CREATE INDEX IF NOT EXISTS idx_work_item_project
      ON work_item(project_id, person_id);
  `);
}

export function ensureExtendedQueryIndexes(db) {
  db.exec(`
    -- Cover R1/R2 identity attribute lookups during ingestion.
    CREATE INDEX IF NOT EXISTS idx_identity_attr_lookup
      ON identity_attr(type, norm_value, authority, identity_id);

    -- Cover reverse evidence lookup by source_version_id (timeline & retraction).
    CREATE INDEX IF NOT EXISTS idx_evidence_source_work_item
      ON evidence(source_version_id, work_item_id);

    -- Cover work item decision history queries.
    CREATE INDEX IF NOT EXISTS idx_decision_work_item_created
      ON decision(work_item_id, created_at DESC);

    -- Cover person company resolution via affiliation.
    CREATE INDEX IF NOT EXISTS idx_affiliation_person_valid
      ON affiliation(person_id, valid_to, valid_from DESC);

    -- Cover identity suggestion counts & listing.
    CREATE INDEX IF NOT EXISTS idx_identity_link_suggested
      ON identity_link(person_id, identity_id) WHERE status = 'suggested';

    -- Cover worker job claiming without temp B-tree sorts.
    CREATE INDEX IF NOT EXISTS idx_job_queue_pending_claim
      ON job_queue(available_at, created_at) WHERE status = 'pending';

    CREATE INDEX IF NOT EXISTS idx_job_queue_leased_claim
      ON job_queue(lease_expires_at, created_at) WHERE status = 'leased';

    -- Cover notification listing ordered by created_at DESC.
    CREATE INDEX IF NOT EXISTS idx_notification_delivery_status_created
      ON notification_delivery(status, created_at DESC);

    -- Cover merged-person reverse lookups.
    CREATE INDEX IF NOT EXISTS idx_person_merged_into
      ON person(merged_into) WHERE merged_into IS NOT NULL;

    -- Cover global judgment run listing ordered by created_at DESC.
    CREATE INDEX IF NOT EXISTS idx_judgment_run_created
      ON judgment_run(created_at DESC);
  `);
}
