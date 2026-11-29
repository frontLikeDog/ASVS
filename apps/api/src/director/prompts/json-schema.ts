import { DIRECTOR_DRAFT_KIND } from '@asvs/domain/director';

/**
 * Hand-written JSON Schema for `response_format` (docs/17 §9.2).
 *
 * We do not pull in `zod-to-json-schema`: the surface we need is small, and a
 * generated schema can silently disagree with the Zod contract. Instead the
 * unit test feeds positive and negative samples through both this schema (via
 * a minimal validator) and the real Zod schema, so a drift fails a test.
 *
 * `additionalProperties: false` everywhere is what makes an injected
 * `eligibility` / `status` field a `schema_extra_field` violation instead of
 * something the compiler quietly ignores.
 */

const sceneSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'ref',
    'role',
    'claimIds',
    'visualType',
    'title',
    'intent',
    'narration',
    'caption',
    'durationSec',
  ],
  properties: {
    ref: { type: 'string', pattern: '^s\\d{1,2}$' },
    existingSceneId: { type: 'string', minLength: 1 },
    role: { type: 'string', enum: ['hook', 'feature', 'step', 'cta'] },
    featureId: { type: 'string', minLength: 1 },
    claimIds: { type: 'array', maxItems: 4, items: { type: 'string', minLength: 1 } },
    visualType: {
      type: 'string',
      enum: ['title', 'motion', 'real_demo', 'generated', 'cta'],
    },
    title: { type: 'string', minLength: 1, maxLength: 40 },
    intent: { type: 'string', minLength: 1, maxLength: 80 },
    narration: { type: 'string', minLength: 1, maxLength: 320 },
    caption: { type: 'string', minLength: 1, maxLength: 64 },
    durationSec: { type: 'number', minimum: 2.5, maximum: 60 },
  },
} as const;

export const DIRECTOR_PLAN_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'kind', 'videoGoal', 'audience', 'scenes', 'openQuestions'],
  properties: {
    schemaVersion: { type: 'string', enum: ['1'] },
    kind: { type: 'string', enum: [DIRECTOR_DRAFT_KIND] },
    videoGoal: { type: 'string', minLength: 1, maxLength: 200 },
    audience: { type: 'string', minLength: 1, maxLength: 120 },
    scenes: { type: 'array', minItems: 3, maxItems: 12, items: sceneSchema },
    openQuestions: {
      type: 'array',
      maxItems: 5,
      items: { type: 'string', maxLength: 160 },
    },
  },
} as const;

/** Intents that must return a full scene list (everything but the read-only two). */
const EDIT_INTENTS = ['edit', 'reorder', 'duration', 'style', 'add', 'delete'] as const;
const READ_ONLY_INTENTS = ['question', 'refuse'] as const;

export const DIRECTOR_COMMAND_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['schemaVersion', 'kind', 'intent', 'reply', 'openQuestions'],
  properties: {
    schemaVersion: { type: 'string', enum: ['1'] },
    kind: { type: 'string', enum: [DIRECTOR_DRAFT_KIND] },
    intent: {
      type: 'string',
      enum: [...EDIT_INTENTS, ...READ_ONLY_INTENTS],
    },
    reply: { type: 'string', minLength: 1, maxLength: 600 },
    briefPatch: {
      type: 'object',
      additionalProperties: false,
      properties: {
        durationSec: { type: 'number', minimum: 5, maximum: 300 },
        tone: { type: 'string', enum: ['confident', 'warm', 'technical', 'bold'] },
        style: { type: 'string', enum: ['editorial', 'product', 'bold', 'minimal'] },
      },
    },
    scenes: { type: 'array', minItems: 1, maxItems: 12, items: sceneSchema },
    openQuestions: {
      type: 'array',
      maxItems: 5,
      items: { type: 'string', maxLength: 160 },
    },
  },
  /**
   * `edit` and friends must carry a scene list. Without this branch the model
   * can satisfy `response_format` and still fail Zod, spending a repair round
   * on something the schema could have stated. The reverse direction (Zod also
   * forbids scenes on a question) is not expressible in this dialect and is
   * covered by the consistency test as a documented Zod-stricter case.
   */
  anyOf: [
    { required: ['scenes'], properties: { intent: { enum: [...EDIT_INTENTS] } } },
    { properties: { intent: { enum: [...READ_ONLY_INTENTS] } } },
  ],
} as const;

export const DIRECTOR_REPAIR_JSON_SCHEMA = DIRECTOR_PLAN_JSON_SCHEMA;

export const DIRECTOR_JSON_SCHEMA_NAMES = {
  plan: 'director_plan_v1',
  command: 'director_command_v1',
  repair: 'director_repair_v1',
} as const;
