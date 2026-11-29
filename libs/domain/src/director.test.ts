import { describe, expect, it } from 'vitest';
import {
  DIRECTOR_DRAFT_KIND,
  directorCommandDraftV1Schema,
  directorDraftV1Schema,
  type DirectorDraftV1,
} from './director';
import { directorMessageSchema } from './schemas';

const baseScene = {
  ref: 's1',
  role: 'hook' as const,
  claimIds: [],
  visualType: 'title' as const,
  title: '开场',
  intent: '建立注意力',
  narration: '开场旁白。',
  caption: '开场',
  durationSec: 5,
};

const featureScene = {
  ref: 's2',
  role: 'feature' as const,
  featureId: 'feat_1',
  claimIds: ['claim_1'],
  visualType: 'motion' as const,
  title: '功能',
  intent: '展示功能',
  narration: '功能旁白。',
  caption: '功能',
  durationSec: 8,
};

const ctaScene = {
  ref: 's3',
  role: 'cta' as const,
  claimIds: [],
  visualType: 'cta' as const,
  title: 'CTA',
  intent: '收束',
  narration: '现在开始。',
  caption: 'CTA',
  durationSec: 4,
};

function plan(overrides: Partial<DirectorDraftV1> = {}): unknown {
  return {
    schemaVersion: '1',
    kind: DIRECTOR_DRAFT_KIND,
    videoGoal: '介绍更新',
    audience: '产品团队',
    scenes: [baseScene, featureScene, ctaScene],
    openQuestions: [],
    ...overrides,
  };
}

function issuePaths(result: { success: boolean; error?: { issues: Array<{ path: (string | number)[] }> } }): string {
  return (result.error?.issues ?? []).map((issue) => issue.path.join('.')).join('|');
}

describe('directorDraftV1Schema', () => {
  it('接受一份合法的策划草稿并保留字段', () => {
    const parsed = directorDraftV1Schema.parse(plan());
    expect(parsed.scenes).toHaveLength(3);
    expect(parsed.scenes[0]?.role).toBe('hook');
  });

  it('.strict() 拒绝模型试图写入的 eligibility 字段', () => {
    const result = directorDraftV1Schema.safeParse(plan({ eligibility: 'publishable' } as never));
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain('eligibility');
  });

  it('拒绝非法的 kind 标记', () => {
    const result = directorDraftV1Schema.safeParse(plan({ kind: 'asvs.something-else' } as never));
    expect(result.success).toBe(false);
  });

  it('ref 必须唯一', () => {
    const result = directorDraftV1Schema.safeParse(
      plan({ scenes: [baseScene, { ...featureScene, ref: 's1' }, ctaScene] }),
    );
    expect(result.success).toBe(false);
    expect(issuePaths(result)).toContain('scenes.1.ref');
  });

  it('existingSceneId 必须唯一', () => {
    const result = directorDraftV1Schema.safeParse(
      plan({
        scenes: [
          { ...baseScene, existingSceneId: 'scene_a' },
          { ...featureScene, existingSceneId: 'scene_a' },
          ctaScene,
        ],
      }),
    );
    expect(result.success).toBe(false);
    expect(issuePaths(result)).toContain('scenes.1.existingSceneId');
  });

  it('首镜必须是 hook、末镜必须是 cta', () => {
    const first = directorDraftV1Schema.safeParse(
      plan({ scenes: [featureScene, featureScene, ctaScene].map((scene, index) => ({ ...scene, ref: `s${index + 1}` })) }),
    );
    expect(first.success).toBe(false);
    expect(issuePaths(first)).toContain('scenes.0.role');

    const last = directorDraftV1Schema.safeParse(
      plan({ scenes: [baseScene, featureScene, featureScene].map((scene, index) => ({ ...scene, ref: `s${index + 1}` })) }),
    );
    expect(last.success).toBe(false);
    expect(issuePaths(last)).toContain('scenes.2.role');
  });

  it('feature / step 必须带 featureId', () => {
    const { featureId: _omit, ...withoutFeature } = featureScene;
    const result = directorDraftV1Schema.safeParse(plan({ scenes: [baseScene, withoutFeature, ctaScene] }));
    expect(result.success).toBe(false);
    expect(issuePaths(result)).toContain('scenes.1.featureId');
  });

  it('hook / cta 不得带 claimIds，也不得用 real_demo', () => {
    const withClaim = directorDraftV1Schema.safeParse(
      plan({ scenes: [{ ...baseScene, claimIds: ['claim_1'] }, featureScene, ctaScene] }),
    );
    expect(withClaim.success).toBe(false);
    expect(issuePaths(withClaim)).toContain('scenes.0.claimIds');

    const withDemo = directorDraftV1Schema.safeParse(
      plan({ scenes: [baseScene, featureScene, { ...ctaScene, visualType: 'real_demo' }] }),
    );
    expect(withDemo.success).toBe(false);
    expect(issuePaths(withDemo)).toContain('scenes.2.visualType');
  });

  it('real_demo 只能出现在 feature / step', () => {
    const result = directorDraftV1Schema.safeParse(
      plan({
        scenes: [baseScene, { ...featureScene, role: 'step', visualType: 'real_demo' }, ctaScene],
      }),
    );
    expect(result.success).toBe(true);
  });

  it('镜头数量必须 ≥ 3 且 ≤ 12', () => {
    expect(directorDraftV1Schema.safeParse(plan({ scenes: [baseScene, ctaScene] })).success).toBe(false);
  });
});

describe('directorCommandDraftV1Schema', () => {
  const base = {
    schemaVersion: '1',
    kind: DIRECTOR_DRAFT_KIND,
    intent: 'edit',
    reply: '已调整',
    openQuestions: [],
  };

  it('edit 必须给出完整镜头列表', () => {
    expect(directorCommandDraftV1Schema.safeParse(base).success).toBe(false);
    expect(
      directorCommandDraftV1Schema.safeParse({ ...base, scenes: [baseScene] }).success,
    ).toBe(true);
  });

  it('question / refuse 不得带 scenes 或 briefPatch', () => {
    const question = { ...base, intent: 'question', reply: '这是一个问题' };
    expect(directorCommandDraftV1Schema.safeParse(question).success).toBe(true);
    expect(
      directorCommandDraftV1Schema.safeParse({ ...question, scenes: [baseScene] }).success,
    ).toBe(false);
    expect(
      directorCommandDraftV1Schema.safeParse({ ...question, briefPatch: { durationSec: 20 } }).success,
    ).toBe(false);
  });

  it('briefPatch 只接受三个已知字段', () => {
    const result = directorCommandDraftV1Schema.safeParse({
      ...base,
      briefPatch: { durationSec: 20, unknown: true },
    });
    expect(result.success).toBe(false);
  });

  it('命令草稿不要求首尾为 hook / cta（原视频可能不是这样）', () => {
    const result = directorCommandDraftV1Schema.safeParse({
      ...base,
      scenes: [{ ...featureScene, existingSceneId: 'scene_keep' }],
    });
    expect(result.success).toBe(true);
  });
});

describe('directorMessageSchema.generation', () => {
  it('旧消息不带 generation 仍然合法', () => {
    expect(
      directorMessageSchema.safeParse({
        id: 'dm_1',
        role: 'assistant',
        text: '旧回复',
        at: '2026-11-29T00:00:00.000Z',
      }).success,
    ).toBe(true);
  });

  it('带来源标记的新消息合法，非法来源被拒绝', () => {
    expect(
      directorMessageSchema.safeParse({
        id: 'dm_2',
        role: 'assistant',
        text: '新回复',
        at: '2026-11-29T00:00:00.000Z',
        generation: { id: 'dgen_abcdef', source: 'ai', model: 'm1', promptVersion: '1.0.0' },
      }).success,
    ).toBe(true);
    expect(
      directorMessageSchema.safeParse({
        id: 'dm_3',
        role: 'assistant',
        text: '新回复',
        at: '2026-11-29T00:00:00.000Z',
        generation: { id: 'dgen_abcdef', source: 'magic' },
      }).success,
    ).toBe(false);
  });

  it('消息 schema 允许 model / promptVersion 缺省', () => {
    expect(
      directorMessageSchema.safeParse({
        id: 'dm_4',
        role: 'assistant',
        text: '规则草案',
        at: '2026-11-29T00:00:00.000Z',
        generation: { id: 'dgen_abcdef', source: 'rules_fallback' },
      }).success,
    ).toBe(true);
  });
});
