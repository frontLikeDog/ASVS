// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { LAUNCHED_OVERCLAIM_PATTERN as SOURCE_OVERCLAIM, LIMITATION_PATTERN as SOURCE_LIMITATION } from '../qa/fact-content-qa';
import {
  LAUNCHED_OVERCLAIM_PATTERN,
  LIMITATION_PATTERN,
  assertsBlockedClaim,
  commandPolicyContext,
  evaluateCommandDraft,
  evaluatePlanDraft,
  narrationTooLong,
  overclaims,
  unsupportedNumbers,
  type PolicyContext,
} from './policy';
import { claim, draft, draftScene, feature, brief } from './testing/fixtures';

/**
 * docs/17 §7 — one positive and one negative case per rule.
 *
 * The first test is the important one: 5E must not carry a private copy of the
 * overclaim regex. `toBe` is reference equality, so it fails the moment
 * someone inlines a regex here instead of importing 5D's.
 */

describe('正则来源', () => {
  it('夸大词与限定词正则与 fact-content-qa.ts 是同一个引用', () => {
    expect(LAUNCHED_OVERCLAIM_PATTERN).toBe(SOURCE_OVERCLAIM);
    expect(LIMITATION_PATTERN).toBe(SOURCE_LIMITATION);
  });
});

function context(overrides: Partial<PolicyContext> = {}): PolicyContext {
  const featureA = feature({ id: 'feat_knowledge', claimIds: ['claim_pub'] });
  const featureB = feature({ id: 'feat_other', name: '导出', claimIds: ['claim_b'] });
  return {
    brief: brief({ featureIds: ['feat_knowledge', 'feat_other'] }),
    features: [featureA, featureB],
    claims: [
      claim({ id: 'claim_pub', featureId: 'feat_knowledge', status: 'verified', eligibility: 'publishable' }),
      claim({
        id: 'claim_b',
        featureId: 'feat_other',
        statement: '导出支持一次带走全部素材。',
        status: 'verified',
        eligibility: 'publishable',
      }),
      claim({
        id: 'claim_qual',
        featureId: 'feat_knowledge',
        statement: '量规模板即将开放给全部用户。',
        status: 'supported',
        eligibility: 'needs_qualification',
      }),
      claim({
        id: 'claim_blocked',
        featureId: 'feat_knowledge',
        statement: '智能剪辑已经全面上线并默认开启。',
        status: 'proposed',
        eligibility: 'blocked_unverified',
      }),
    ],
    ...overrides,
  };
}

function ruleIds(result: { blockers: Array<{ ruleId: string }> }): string[] {
  return result.blockers.map((item) => item.ruleId);
}

describe('director.overclaim', () => {
  it('hook 镜头出现「已上线」一律拦截（无声明支撑）', () => {
    const text = '知识中心已上线。';
    expect(overclaims(text, draftScene({ role: 'hook' }), new Map())).toBe(true);
  });

  it('feature 镜头引用 publishable 声明时允许', () => {
    const result = evaluatePlanDraft(
      draft({
        scenes: [
          draftScene(),
          draftScene({
            ref: 's2',
            role: 'feature',
            featureId: 'feat_knowledge',
            claimIds: ['claim_pub'],
            visualType: 'motion',
            title: '知识中心已上线',
            intent: '展示',
            narration: '知识中心已上线。',
            caption: '知识中心',
            durationSec: 10,
          }),
          draftScene({ ref: 's3', role: 'cta', visualType: 'cta', title: 'CTA', narration: '现在开始。', caption: 'CTA' }),
        ],
      }),
      context(),
    );
    expect(ruleIds(result)).not.toContain('director.overclaim');
  });

  it('feature 镜头引用 needs_qualification 声明时仍拦截', () => {
    const result = evaluatePlanDraft(
      draft({
        scenes: [
          draftScene(),
          draftScene({
            ref: 's2',
            role: 'feature',
            featureId: 'feat_knowledge',
            claimIds: ['claim_qual'],
            visualType: 'motion',
            title: '已全量开放',
            intent: '展示',
            narration: '量规模板已全量开放。',
            caption: '量规模板',
            durationSec: 10,
          }),
          draftScene({ ref: 's3', role: 'cta', visualType: 'cta', title: 'CTA', narration: '现在开始。', caption: 'CTA' }),
        ],
      }),
      context(),
    );
    expect(ruleIds(result)).toContain('director.overclaim');
  });
});

describe('director.blocked_claim_asserted', () => {
  it('逐字复述不可发布声明且无限定词 → blocker', () => {
    const claims = new Map([['claim_blocked', claim({ id: 'claim_blocked', statement: '智能剪辑已经全面上线并默认开启。', status: 'proposed', eligibility: 'blocked_unverified' })]]);
    const scene = draftScene({
      ref: 's2',
      role: 'feature',
      featureId: 'feat_knowledge',
      claimIds: ['claim_blocked'],
      title: '智能剪辑',
      intent: '展示',
      narration: '智能剪辑已经全面上线并默认开启。',
      caption: '智能剪辑',
    });
    const offenders = assertsBlockedClaim(`${scene.title}\n${scene.narration}\n${scene.caption}`, scene, claims);
    expect(offenders.map((item) => item.id)).toEqual(['claim_blocked']);
  });

  it('带限定词（待验证）时不判为复述', () => {
    const claims = new Map([['claim_blocked', claim({ id: 'claim_blocked', statement: '智能剪辑已经全面上线并默认开启。', status: 'proposed', eligibility: 'blocked_unverified' })]]);
    const scene = draftScene({
      ref: 's2',
      role: 'feature',
      featureId: 'feat_knowledge',
      claimIds: ['claim_blocked'],
      narration: '智能剪辑已经全面上线并默认开启（待验证）。',
    });
    expect(assertsBlockedClaim(scene.narration, scene, claims)).toHaveLength(0);
  });
});

describe('director.unknown_* / claim_feature_mismatch', () => {
  it('引用 brief 外功能 → unknown_feature', () => {
    const result = evaluatePlanDraft(
      draft({
        scenes: [
          draftScene(),
          draftScene({
            ref: 's2',
            role: 'feature',
            featureId: 'feat_outside',
            claimIds: [],
            visualType: 'motion',
            title: '外部功能',
            intent: '展示',
            narration: '外部功能。',
            caption: '外部功能',
          }),
          draftScene({ ref: 's3', role: 'cta', visualType: 'cta', title: 'CTA', narration: '现在开始。', caption: 'CTA' }),
        ],
      }),
      context(),
    );
    expect(ruleIds(result)).toContain('director.unknown_feature');
  });

  it('引用不存在的 claim → unknown_claim', () => {
    const result = evaluatePlanDraft(
      draft({
        scenes: [
          draftScene(),
          draftScene({
            ref: 's2',
            role: 'feature',
            featureId: 'feat_knowledge',
            claimIds: ['claim_missing'],
            visualType: 'motion',
            title: '功能',
            intent: '展示',
            narration: '功能。',
            caption: '功能',
          }),
          draftScene({ ref: 's3', role: 'cta', visualType: 'cta', title: 'CTA', narration: '现在开始。', caption: 'CTA' }),
        ],
      }),
      context(),
    );
    expect(ruleIds(result)).toContain('director.unknown_claim');
  });

  it('用 A 功能的声明给 B 功能背书 → claim_feature_mismatch', () => {
    const result = evaluatePlanDraft(
      draft({
        scenes: [
          draftScene(),
          draftScene({
            ref: 's2',
            role: 'feature',
            featureId: 'feat_other',
            claimIds: ['claim_pub'],
            visualType: 'motion',
            title: '导出',
            intent: '展示',
            narration: '导出。',
            caption: '导出',
          }),
          draftScene({ ref: 's3', role: 'cta', visualType: 'cta', title: 'CTA', narration: '现在开始。', caption: 'CTA' }),
        ],
      }),
      context(),
    );
    expect(ruleIds(result)).toContain('director.claim_feature_mismatch');
  });
});

describe('director.banned_phrase / empty_narration', () => {
  it('命中简报禁用词 → blocker', () => {
    const result = evaluatePlanDraft(
      draft({
        scenes: [
          draftScene({ narration: '行业第一的效率工具。' }),
          draft({}).scenes[1]!,
          draft({}).scenes[2]!,
        ],
      }),
      context({ brief: brief({ bannedPhrases: ['行业第一'] }) }),
    );
    expect(ruleIds(result)).toContain('director.banned_phrase');
  });

  it('旁白只有空白 → empty_narration', () => {
    const result = evaluatePlanDraft(
      draft({
        scenes: [
          draftScene({ narration: '   ' }),
          draft({}).scenes[1]!,
          draft({}).scenes[2]!,
        ],
      }),
      context(),
    );
    expect(ruleIds(result)).toContain('director.empty_narration');
  });
});

describe('auto_fixed 与 warning', () => {
  it('引用不可发布声明但字幕无限定词 → missing_qualification (auto_fixed)', () => {
    const result = evaluatePlanDraft(
      draft({
        scenes: [
          draftScene(),
          draftScene({
            ref: 's2',
            role: 'feature',
            featureId: 'feat_knowledge',
            claimIds: ['claim_qual'],
            visualType: 'motion',
            title: '量规模板',
            intent: '展示',
            narration: '量规模板让你快速复用结构。',
            caption: '量规模板',
            durationSec: 10,
          }),
          draftScene({ ref: 's3', role: 'cta', visualType: 'cta', title: 'CTA', narration: '现在开始。', caption: 'CTA' }),
        ],
      }),
      context(),
    );
    expect(result.autoFixed.map((item) => item.ruleId)).toContain('director.missing_qualification');
    expect(ruleIds(result)).not.toContain('director.missing_qualification');
  });

  it('real_demo 条件不全 → real_demo_not_eligible (auto_fixed)', () => {
    const result = evaluatePlanDraft(
      draft({
        scenes: [
          draftScene(),
          draftScene({
            ref: 's2',
            role: 'feature',
            featureId: 'feat_knowledge',
            claimIds: ['claim_qual'],
            visualType: 'real_demo',
            title: '量规模板',
            intent: '展示',
            narration: '量规模板让你快速复用结构。',
            caption: '量规模板',
            durationSec: 10,
          }),
          draftScene({ ref: 's3', role: 'cta', visualType: 'cta', title: 'CTA', narration: '现在开始。', caption: 'CTA' }),
        ],
      }),
      context(),
    );
    expect(result.autoFixed.map((item) => item.ruleId)).toContain('director.real_demo_not_eligible');
  });

  it('中文旁白超过 durationSec × 5 字 → narration_too_long warning', () => {
    expect(narrationTooLong('一'.repeat(31), 6, 'zh-CN')).toBe(true);
    expect(narrationTooLong('一'.repeat(24), 6, 'zh-CN')).toBe(false);
  });

  it('英文按词计算：durationSec × 2.8', () => {
    expect(narrationTooLong('word '.repeat(18), 6, 'en-US')).toBe(true);
    expect(narrationTooLong('word '.repeat(12), 6, 'en-US')).toBe(false);
  });

  it('编造的百分比 → unsupported_number', () => {
    const features = [feature({ summary: '每个卖点都能回到已核验的证据。' })];
    const numbers = unsupportedNumbers('效率提升 300%，覆盖 87% 的团队。', features, []);
    expect(numbers).toContain('300%');
    expect(numbers).toContain('87%');
  });

  it('事实中存在的数字不报警', () => {
    const features = [feature({ summary: '支持 12 种模板。' })];
    expect(unsupportedNumbers('支持 12 种模板。', features, [])).toEqual([]);
  });
});

describe('命令草稿', () => {
  it('question / refuse 不做镜头校验', () => {
    const result = evaluateCommandDraft(
      {
        schemaVersion: '1',
        kind: 'asvs.director-draft',
        intent: 'question',
        reply: '这是一个问题。',
        openQuestions: [],
      },
      context(),
    );
    expect(result.blocked).toBe(false);
  });

  it('引用原视频不存在的镜头 → unknown_scene', () => {
    const result = evaluateCommandDraft(
      {
        schemaVersion: '1',
        kind: 'asvs.director-draft',
        intent: 'edit',
        reply: '已调整。',
        scenes: [
          draftScene({
            existingSceneId: 'scene_ghost',
            role: 'feature',
            featureId: 'feat_knowledge',
            claimIds: [],
            visualType: 'motion',
            title: '功能',
            narration: '功能。',
            caption: '功能',
          }),
        ],
        openQuestions: [],
      },
      { ...context(), existingSceneIds: new Set(['scene_intro', 'scene_feature', 'scene_cta']) },
    );
    expect(ruleIds(result)).toContain('director.unknown_scene');
  });
});

describe('commandPolicyContext', () => {
  it('只保留简报内的功能与其声明，并收集镜头 id', () => {
    const ctx = commandPolicyContext(
      brief({ featureIds: ['feat_knowledge'] }),
      [feature({ id: 'feat_knowledge', claimIds: ['claim_pub'] }), feature({ id: 'feat_other' })],
      [
        claim({ id: 'claim_pub', featureId: 'feat_knowledge' }),
        claim({ id: 'claim_b', featureId: 'feat_other' }),
      ],
      ['scene_a'],
    );
    expect(ctx.features.map((item) => item.id)).toEqual(['feat_knowledge']);
    expect(ctx.claims.map((item) => item.id)).toEqual(['claim_pub']);
    expect(ctx.existingSceneIds?.has('scene_a')).toBe(true);
  });
});
