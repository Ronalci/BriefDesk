export const CORE_QUERY_INDEX_NAMES = Object.freeze([
  'idx_identity_link_person_status',
  'idx_source_version_sender_active',
  'idx_source_version_project_active',
  'idx_work_item_person_updated',
  'idx_work_item_project',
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
