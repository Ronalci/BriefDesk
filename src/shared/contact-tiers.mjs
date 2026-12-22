export const CONTACT_TIERS = Object.freeze(['S', 'A', 'B', 'C']);

export const TIER_TO_PRIORITY = Object.freeze({
  S: 'high',
  A: 'high',
  B: 'normal',
  C: 'low',
});

export const PRIORITY_TO_TIER = Object.freeze({
  high: 'A',
  normal: 'B',
  low: 'C',
});

export const TIER_RANK = Object.freeze({
  S: 0,
  A: 1,
  B: 2,
  C: 3,
});

export const TIER_SCORE = Object.freeze({
  S: 40,
  A: 25,
  B: 10,
  C: 0,
});

export const PARTICIPANT_ROLES = Object.freeze([
  'primary',
  'decision_maker',
  'verifier',
  'assistant',
  'collaborator',
]);

export const RELATION_TYPES = Object.freeze([
  'reports_to',
  'assistant_of',
  'introduced_by',
  'partner_with',
]);

export const MANUAL_PRIORITY_VALUES = Object.freeze(['boost', 'demote']);

const VALID_TIER_SET = new Set(CONTACT_TIERS);

export function normalizeTier(raw) {
  if (raw === null || raw === undefined) return null;
  const val = String(raw).trim().toUpperCase();
  return VALID_TIER_SET.has(val) ? val : null;
}

export function tierToPriority(tier) {
  const norm = normalizeTier(tier);
  return norm ? TIER_TO_PRIORITY[norm] : 'normal';
}

export function priorityToTier(priority) {
  const norm = String(priority || '').trim().toLowerCase();
  return PRIORITY_TO_TIER[norm] || 'B';
}

/**
 * Resolve a person's effective S/A/B/C tier with legacy `priority` compatibility:
 * - Explicit user-assigned tier (`tier_source === 'user'`) always wins.
 * - Any non-default tier (`S`, `A`, `C`) always wins.
 * - When `tier` is the default `'B'` and `tier_source !== 'user'`, fall back to `priority`
 *   so direct SQL inserts that only populate `priority='high'|'low'` remain accurate.
 */
export function resolveEffectiveTier(person) {
  if (!person) return 'B';
  const tier = normalizeTier(person.tier);
  const tierSource = String(person.tier_source || person.tierSource || 'system').toLowerCase();
  if (tier && (tier !== 'B' || tierSource === 'user')) {
    return tier;
  }
  return priorityToTier(person.priority);
}

export function higherTier(tierA, tierB) {
  const a = normalizeTier(tierA) || 'B';
  const b = normalizeTier(tierB) || 'B';
  return (TIER_RANK[a] ?? 2) <= (TIER_RANK[b] ?? 2) ? a : b;
}

export function tierRankOf(personOrTier) {
  const tier = typeof personOrTier === 'string'
    ? (normalizeTier(personOrTier) || priorityToTier(personOrTier))
    : resolveEffectiveTier(personOrTier);
  return TIER_RANK[tier] ?? 2;
}
