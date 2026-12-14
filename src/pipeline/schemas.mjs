/**
 * Strict JSON Schemas & zero-dependency runtime validator for BriefDesk's 3-stage pipeline.
 */

const citationSchema = {
  type: 'object',
  required: ['sourceId', 'version', 'quote'],
  properties: {
    sourceId: { type: 'string', minLength: 1 },
    version: { type: 'integer', minimum: 1 },
    quote: { type: 'string', minLength: 1 },
  },
};

export const EXTRACT_SCHEMA = {
  type: 'object',
  required: [
    'sourceId',
    'version',
    'facts',
    'requests',
    'conditions',
    'commitments',
    'customerDeadline',
    'risks',
    'unknowns',
    'citations',
  ],
  properties: {
    sourceId: { type: 'string', minLength: 1 },
    version: { type: 'integer', minimum: 1 },
    channel: { type: 'string' },
    sender: { type: 'string' },
    date: { type: 'string' },
    facts: { type: 'array', items: { type: 'string' } },
    requests: { type: 'array', items: { type: 'string' } },
    conditions: { type: 'array', items: { type: 'string' } },
    commitments: { type: 'array', items: { type: 'string' } },
    customerDeadline: { type: ['string', 'null'] },
    risks: { type: 'array', items: { type: 'string' } },
    unknowns: { type: 'array', items: { type: 'string' } },
    citations: { type: 'array', minItems: 1, items: citationSchema },
  },
};

export const CANDIDATE_CARD_SCHEMA = {
  type: 'object',
  required: [
    'title',
    'summary',
    'person',
    'project',
    'customerDeadline',
    'suggestedFollowupTime',
    'replyStatus',
    'hasExternalCommitment',
    'conflictNotes',
    'unknowns',
    'recommendation',
    'strategy',
    'nextStep',
    'riskTriggers',
    'citations',
  ],
  properties: {
    title: { type: 'string', minLength: 1 },
    summary: { type: 'string', minLength: 1 },
    person: { type: 'string', minLength: 1 },
    project: { type: 'string', minLength: 1 },
    customerDeadline: { type: ['string', 'null'] },
    suggestedFollowupTime: { type: ['string', 'null'] },
    replyStatus: { type: ['string', 'null'] },
    hasExternalCommitment: { type: 'boolean' },
    conflictNotes: { type: 'array', items: { type: 'string' } },
    unknowns: { type: 'array', items: { type: 'string' } },
    recommendation: { type: 'string', minLength: 1 },
    strategy: { type: 'string', minLength: 1 },
    nextStep: { type: 'string', minLength: 1 },
    riskTriggers: { type: 'array', items: { type: 'string' } },
    citations: { type: 'array', minItems: 1, items: citationSchema },
  },
};

export const REVIEW_SCHEMA = {
  type: 'object',
  required: [
    'reconstructedFacts',
    'verdict',
    'issues',
    'missingEvidence',
    'revisionInstructions',
    'verificationAction',
  ],
  properties: {
    reconstructedFacts: { type: 'array', items: { type: 'string' } },
    verdict: { type: 'string', enum: ['pass', 'revise', 'pending_verification'] },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        required: ['code', 'field', 'reason'],
        properties: {
          code: { type: 'string', minLength: 1 },
          field: { type: 'string', minLength: 1 },
          reason: { type: 'string', minLength: 1 },
        },
      },
    },
    missingEvidence: { type: 'array', items: { type: 'string' } },
    revisionInstructions: { type: ['string', 'null'] },
    verificationAction: { type: ['string', 'null'] },
  },
};

function matchesType(value, expected) {
  if (Array.isArray(expected)) return expected.some((t) => matchesType(value, t));
  if (expected === 'null') return value === null;
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expected === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  return typeof value === expected;
}

export function validateSchema(value, schema, path = '$') {
  const errors = [];
  if (!matchesType(value, schema.type)) {
    errors.push(`${path}: expected ${JSON.stringify(schema.type)}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`);
    return errors;
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`);
  }

  if (typeof value === 'string' && schema.minLength && value.trim().length < schema.minLength) {
    errors.push(`${path}: string length < ${schema.minLength}`);
  }

  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) {
    errors.push(`${path}: number < ${schema.minimum}`);
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: array length < ${schema.minItems}`);
    }
    if (schema.items) {
      value.forEach((item, index) => {
        errors.push(...validateSchema(item, schema.items, `${path}[${index}]`));
      });
    }
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const req of schema.required || []) {
      if (!(req in value)) errors.push(`${path}.${req}: missing required field`);
    }
    for (const [key, propSchema] of Object.entries(schema.properties || {})) {
      if (key in value) {
        errors.push(...validateSchema(value[key], propSchema, `${path}.${key}`));
      }
    }
  }

  return errors;
}
