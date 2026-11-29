// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { directorCommandDraftV1Schema, directorDraftV1Schema } from '@asvs/domain/director';
import {
  DIRECTOR_COMMAND_JSON_SCHEMA,
  DIRECTOR_PLAN_JSON_SCHEMA,
  DIRECTOR_REPAIR_JSON_SCHEMA,
} from './json-schema';

/**
 * docs/17 §9.2 — the hand-written JSON Schema and the Zod contract must agree.
 *
 * The provider constrains the model with the JSON Schema; we then validate with
 * Zod. If the two drift, a model can satisfy `response_format` and still fail
 * every attempt (an unrecoverable repair loop), or worse, an injected field
 * could slip past one of them. This minimal validator covers exactly the
 * keywords our schemas use: type / required / enum / min|maxLength /
 * min|maxItems / minimum / maximum / pattern / additionalProperties.
 */

type JsonSchema = Record<string, unknown>;

function validate(schema: JsonSchema, value: unknown, path = '(root)'): string[] {
  const errors: string[] = [];
  const type = schema.type;
  // A typeless `{ enum }` node constrains the value on its own.
  if (type === undefined && Array.isArray(schema.enum)) {
    return (schema.enum as unknown[]).includes(value) ? [] : [`${path}: enum`];
  }
  if (type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [`${path}: not object`];
    const record = value as Record<string, unknown>;
    const required = (schema.required as string[] | undefined) ?? [];
    for (const key of required) {
      if (!(key in record)) errors.push(`${path}.${key}: required`);
    }
    const properties = (schema.properties as Record<string, JsonSchema> | undefined) ?? {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!(key in properties)) errors.push(`${path}.${key}: additionalProperties`);
      }
    }
    for (const [key, child] of Object.entries(properties)) {
      if (key in record) errors.push(...validate(child, record[key], `${path}.${key}`));
    }
    return errors;
  }
  if (type === 'array') {
    if (!Array.isArray(value)) return [`${path}: not array`];
    const min = schema.minItems as number | undefined;
    const max = schema.maxItems as number | undefined;
    if (min !== undefined && value.length < min) errors.push(`${path}: minItems`);
    if (max !== undefined && value.length > max) errors.push(`${path}: maxItems`);
    const items = schema.items as JsonSchema | undefined;
    value.forEach((entry, index) => {
      if (items) errors.push(...validate(items, entry, `${path}[${index}]`));
    });
    return errors;
  }
  if (type === 'string') {
    if (typeof value !== 'string') return [`${path}: not string`];
    const minLength = schema.minLength as number | undefined;
    const maxLength = schema.maxLength as number | undefined;
    if (minLength !== undefined && value.length < minLength) errors.push(`${path}: minLength`);
    if (maxLength !== undefined && value.length > maxLength) errors.push(`${path}: maxLength`);
    const values = schema.enum as string[] | undefined;
    if (values && !values.includes(value)) errors.push(`${path}: enum`);
    const pattern = schema.pattern as string | undefined;
    if (pattern && !new RegExp(pattern).test(value)) errors.push(`${path}: pattern`);
    return errors;
  }
  if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return [`${path}: not number`];
    const minimum = schema.minimum as number | undefined;
    const maximum = schema.maximum as number | undefined;
    if (minimum !== undefined && value < minimum) errors.push(`${path}: minimum`);
    if (maximum !== undefined && value > maximum) errors.push(`${path}: maximum`);
    return errors;
  }
  return errors;
}

/**
 * `anyOf` branches are partial-object constraints (required / property enums),
 * so they are evaluated as "does this branch match" and the whole node fails
 * only when no branch matches.
 */
function validateAnyOf(schema: JsonSchema, value: unknown, path: string): string[] {
  const branches = schema.anyOf as JsonSchema[] | undefined;
  if (!branches) return validate(schema, value, path);
  const withoutAnyOf: JsonSchema = { ...schema };
  delete withoutAnyOf.anyOf;
  const baseErrors = validate(withoutAnyOf, value, path);
  if (baseErrors.length > 0) return baseErrors;
  const matched = branches.some((branch) => validateOverlay(branch, value, path).length === 0);
  return matched ? [] : [`${path}: anyOf`];
}

function validateOverlay(schema: JsonSchema, value: unknown, path: string): string[] {
  const record = value as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of (schema.required as string[] | undefined) ?? []) {
    if (!(key in record)) errors.push(`${path}.${key}: required`);
  }
  const properties = (schema.properties as Record<string, JsonSchema> | undefined) ?? {};
  for (const [key, child] of Object.entries(properties)) {
    if (key in record) errors.push(...validate(child, record[key], `${path}.${key}`));
  }
  return errors;
}

function zodIssues<T>(schema: { safeParse(value: unknown): { success: boolean; error?: { issues: Array<unknown> } } }, value: unknown): number {
  const result = schema.safeParse(value);
  return result.success ? 0 : (result.error?.issues.length ?? 1);
}

const SCENE = {
  ref: 's1',
  role: 'hook',
  claimIds: [] as string[],
  visualType: 'title',
  title: '开场',
  intent: '建立注意力',
  narration: '这次更新值得你花一点时间。',
  caption: '开场',
  durationSec: 5,
};

const FEATURE_SCENE = {
  ref: 's2',
  role: 'feature',
  featureId: 'feat_1',
  claimIds: ['claim_1'],
  visualType: 'motion',
  title: '功能',
  intent: '展示功能',
  narration: '功能旁白。',
  caption: '功能',
  durationSec: 8,
};

const CTA_SCENE = {
  ref: 's3',
  role: 'cta',
  claimIds: [] as string[],
  visualType: 'cta',
  title: 'CTA',
  intent: '收束',
  narration: '现在开始。',
  caption: 'CTA',
  durationSec: 4,
};

function planDraft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: '1',
    kind: 'asvs.director-draft',
    videoGoal: '介绍更新',
    audience: '产品团队',
    scenes: [SCENE, FEATURE_SCENE, CTA_SCENE],
    openQuestions: [],
    ...overrides,
  };
}

describe('director plan · JSON Schema 与 Zod 一致性', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['合法草稿', planDraft()],
    ['非法 kind', planDraft({ kind: 'asvs.other' })],
    ['额外字段 eligibility', planDraft({ eligibility: 'publishable' })],
    ['缺少 audience', (() => { const copy = planDraft(); delete copy.audience; return copy; })()],
    ['镜头不足 3 个', planDraft({ scenes: [SCENE, CTA_SCENE] })],
    ['ref 格式非法', planDraft({ scenes: [SCENE, { ...FEATURE_SCENE, ref: 'x1' }, CTA_SCENE] })],
    ['durationSec 越界', planDraft({ scenes: [SCENE, { ...FEATURE_SCENE, durationSec: 61 }, CTA_SCENE] })],
    ['title 过长', planDraft({ scenes: [SCENE, { ...FEATURE_SCENE, title: 't'.repeat(41) }, CTA_SCENE] })],
    ['claimIds 超过 4 条', planDraft({ scenes: [SCENE, { ...FEATURE_SCENE, claimIds: ['a', 'b', 'c', 'd', 'e'] }, CTA_SCENE] })],
    ['镜头带额外字段', planDraft({ scenes: [SCENE, { ...FEATURE_SCENE, status: 'approved' }, CTA_SCENE] })],
    ['openQuestions 超过 5 条', planDraft({ openQuestions: ['1', '2', '3', '4', '5', '6'] })],
    ['顶层是数组', [] as unknown as Record<string, unknown>],
  ];

  it.each(cases)('%s：两者结论一致', (_label, value) => {
    const jsonErrors = validate(DIRECTOR_PLAN_JSON_SCHEMA as JsonSchema, value);
    const zodCount = zodIssues(directorDraftV1Schema, value);
    if (jsonErrors.length > 0) expect(zodCount).toBeGreaterThan(0);
    else expect(zodCount).toBe(0);
  });
});

describe('director command · JSON Schema 与 Zod 一致性', () => {
  const base = {
    schemaVersion: '1',
    kind: 'asvs.director-draft',
    intent: 'edit',
    reply: '已调整',
    openQuestions: [],
  };

  const cases: Array<[string, Record<string, unknown>]> = [
    ['question 不带镜头', { ...base, intent: 'question' }],
    ['edit 带完整镜头', { ...base, scenes: [SCENE] }],
    ['edit 缺镜头', base],
    ['额外顶层字段', { ...base, scenes: [SCENE], notes: 'x' }],
    ['briefPatch 只有已知字段', { ...base, scenes: [SCENE], briefPatch: { durationSec: 20 } }],
    ['briefPatch 额外字段', { ...base, scenes: [SCENE], briefPatch: { durationSec: 20, unknown: 1 } }],
    ['未知 intent', { ...base, intent: 'rewrite', scenes: [SCENE] }],
  ];

  it.each(cases)('%s：两者结论一致', (_label, value) => {
    const jsonErrors = validateAnyOf(DIRECTOR_COMMAND_JSON_SCHEMA as JsonSchema, value, '(root)');
    const zodCount = zodIssues(directorCommandDraftV1Schema, value);
    if (jsonErrors.length > 0) expect(zodCount).toBeGreaterThan(0);
    else expect(zodCount).toBe(0);
  });

  it('唯一允许 Zod 更严的方向：question 不得带 scenes（JSON Schema 无法表达）', () => {
    const value = { ...base, intent: 'question', scenes: [SCENE] };
    expect(validateAnyOf(DIRECTOR_COMMAND_JSON_SCHEMA as JsonSchema, value, '(root)')).toEqual([]);
    expect(zodIssues(directorCommandDraftV1Schema, value)).toBeGreaterThan(0);
  });
});

describe('schema 结构约束', () => {
  it('顶层与镜头都禁止额外字段（注入资格字段必须违规）', () => {
    expect(DIRECTOR_PLAN_JSON_SCHEMA.additionalProperties).toBe(false);
    expect((DIRECTOR_PLAN_JSON_SCHEMA.properties.scenes.items as JsonSchema).additionalProperties).toBe(false);
    expect(DIRECTOR_COMMAND_JSON_SCHEMA.additionalProperties).toBe(false);
    expect((DIRECTOR_COMMAND_JSON_SCHEMA.properties.briefPatch as JsonSchema).additionalProperties).toBe(false);
  });

  it('修复轮与策划轮使用同一 Schema（不做增量补丁）', () => {
    expect(DIRECTOR_REPAIR_JSON_SCHEMA).toBe(DIRECTOR_PLAN_JSON_SCHEMA);
  });
});
