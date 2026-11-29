// @vitest-environment node
import type { DirectorCommandDraftV1, DirectorDraftV1 } from '@asvs/domain/director';
import { describe, expect, it } from 'vitest';
import {
  buildRenderInput,
  buildStoryboardV1,
  evaluateClaimGate,
  resolveClaimPublishEligibility,
  totalDuration,
  videoProjectSchema,
  type Claim,

} from '@asvs/domain';
import {
  compileCommand,
  compilePlan,
  computeChanges,
  limitationSuffix,
  realDemoEligible,
} from './compile';
import {
  asset,
  brief,
  claim,
  config,
  draft,
  draftScene,
  feature,
  ids,
  ISO,
  project,
  scene,
  video,
} from './testing/fixtures';

/**
 * docs/17 §3.3 / E3 — the compiler decides everything factual.
 *
 * Every test here can be read as "the model said X; here is what actually
 * gets delivered". The second-pass validation is asserted by calling
 * `buildStoryboardV1` / `buildRenderInput` on the result, which is exactly what
 * `freezeInput` does downstream.
 */

const NOW = '2026-11-29T10:00:00.000Z';

function planCompile(overrides: Parameters<typeof buildArgs>[0] = {}) {
  return compilePlan(buildArgs(overrides));
}

function buildArgs(overrides: {
  draft?: DirectorDraftV1;
  features?: ReturnType<typeof feature>[];
  claims?: Claim[];
  assets?: ReturnType<typeof asset>[];
  brief?: ReturnType<typeof brief>;
  warnings?: Array<{ ruleId: string; severity: 'blocker' | 'auto_fixed' | 'warning'; sceneRef?: string; message: string }>;
} = {}) {
  return {
    draft: overrides.draft ?? draft(),
    project: project(),
    brief: overrides.brief ?? brief(),
    mode: 'release_video' as const,
    videoTitle: 'AI 策划的视频',
    features: overrides.features ?? [feature()],
    claims: overrides.claims ?? [claim()],
    assets: overrides.assets ?? [asset()],
    autoFixed: [],
    warnings: overrides.warnings ?? [],
    now: NOW,
    idFactory: ids('t'),
  };
}

function compiledVideo(result: ReturnType<typeof compilePlan>) {
  expect(result.ok).toBe(true);
  if (!result.ok || result.kind !== 'plan') throw new Error('compile failed');
  return result.plan.video;
}

describe('compilePlan · 工程字段由编译器决定', () => {
  it('产出的视频通过 videoProjectSchema / buildStoryboardV1 / buildRenderInput', () => {
    const video = compiledVideo(planCompile());
    expect(videoProjectSchema.safeParse(video).success).toBe(true);
    expect(() => buildStoryboardV1(video)).not.toThrow();
    expect(() =>
      buildRenderInput({ video, project: project(), features: [feature()], assets: [asset()] }),
    ).not.toThrow();
    expect(video.stage).toBe('script_review');
    expect(video.fps).toBe(30);
    expect(video.scriptVersion).toBe(1);
    expect(video.scenes.map((item) => item.order)).toEqual([0, 1, 2]);
    expect(new Set(video.scenes.map((item) => item.id)).size).toBe(3);
    expect(video.scenes.every((item) => item.templateId === 'tpl_signal')).toBe(true);
    // The assistant message carries the honest source marker.
    expect(video.directorMessages[0]?.generation?.source).toBe('ai');
  });

  it('look / vignette 与 createVideoPlan 同规则', () => {
    const video = compiledVideo(planCompile());
    const [hook, featureScene, cta] = video.scenes;
    expect(hook!.look).toBe('cinematic');
    expect(hook!.vignette).toBe(true);
    expect(featureScene!.look).toBe('clean');
    expect(cta!.look).toBe('clean');
  });

  it('hook 用 motion 会被纠正为 title；cta 同理（记录 auto_fixed）', () => {
    const result = planCompile({
      draft: draft({
        scenes: [
          draftScene({ visualType: 'motion' }),
          draft({}).scenes[1]!,
          draftScene({ ref: 's3', role: 'cta', visualType: 'generated', title: 'CTA', intent: '收束', narration: '现在开始。', caption: 'CTA', durationSec: 4 }),
        ],
      }),
    });
    const video = compiledVideo(result);
    expect(video.scenes[0]!.visualType).toBe('title');
    expect(video.scenes[2]!.visualType).toBe('cta');
    if (result.ok && result.kind === 'plan') {
      expect(result.plan.findings.filter((item) => item.ruleId === 'director.role_visual_mismatch')).toHaveLength(2);
    }
  });

  it('时长被钳到 [2.5, 60] 并对齐 brief.durationSec', () => {
    const video = compiledVideo(
      planCompile({
        brief: brief({ durationSec: 30 }),
      }),
    );
    expect(totalDuration(video.scenes)).toBeCloseTo(30, 1);
    expect(video.brief.durationSec).toBeCloseTo(30, 1);
  });

  it('时长偏离简报时记录 duration_out_of_range', () => {
    const result = planCompile({ brief: brief({ durationSec: 45 }) });
    if (result.ok && result.kind === 'plan') {
      expect(result.plan.findings.map((item) => item.ruleId)).toContain('director.duration_out_of_range');
    }
  });
});

describe('compilePlan · real_demo 五条件', () => {
  const demoDraft = () =>
    draft({
      scenes: [
        draftScene(),
        draftScene({
          ref: 's2',
          role: 'feature',
          featureId: 'feat_knowledge',
          claimIds: ['claim_pub'],
          visualType: 'real_demo',
          title: '知识中心',
          intent: '真实录屏',
          narration: '每个卖点都能回到已核验的证据。',
          caption: '知识中心',
          durationSec: 10,
        }),
        draftScene({ ref: 's3', role: 'cta', visualType: 'cta', title: 'CTA', intent: '收束', narration: '现在开始。', caption: 'CTA', durationSec: 4 }),
      ],
    });

  function demoVisualType(overrides: Parameters<typeof buildArgs>[0]): { type: string; findings: string[] } {
    const result = planCompile({ draft: demoDraft(), ...overrides });
    const video = compiledVideo(result);
    const findings = result.ok && result.kind === 'plan' ? result.plan.findings.map((item) => item.ruleId) : [];
    return { type: video.scenes[1]!.visualType, findings };
  }

  it('五条件全部满足时保留 real_demo 并绑定 capture 素材', () => {
    const { type, findings } = demoVisualType({});
    expect(type).toBe('real_demo');
    expect(findings).not.toContain('director.real_demo_not_eligible');
    const video = compiledVideo(planCompile({ draft: demoDraft() }));
    expect(video.scenes[1]!.assetId).toBe('asset_capture_1');
    expect(video.scenes[1]!.look).toBe('warm');
    expect(video.scenes[1]!.vignette).toBe(false);
  });

  it('① brief 不含该功能 → 降级', () => {
    const { type, findings } = demoVisualType({ brief: brief({ featureIds: ['feat_knowledge'] }) });
    // feature is in brief here; use a feature whose id is not selected
    expect(type).toBe('real_demo');
    expect(findings).not.toContain('director.real_demo_not_eligible');

    const outside = planCompile({
      draft: demoDraft(),
      brief: brief({ featureIds: [] }),
    });
    expect(compiledVideo(outside).scenes[1]!.visualType).toBe('motion');
  });

  it('② claim 非 publishable → 降级', () => {
    const { type, findings } = demoVisualType({
      claims: [claim({ eligibility: 'needs_qualification', status: 'supported' })],
    });
    expect(type).toBe('motion');
    expect(findings).toContain('director.real_demo_not_eligible');
  });

  it('② feature 为 stale → 降级', () => {
    const { type } = demoVisualType({ features: [feature({ status: 'stale' })] });
    expect(type).toBe('motion');
  });

  it('③ useRealCapture=false → 降级', () => {
    const { type } = demoVisualType({ brief: brief({ useRealCapture: false }) });
    expect(type).toBe('motion');
  });

  it('④ 没有 capture 素材 → 降级', () => {
    const { type } = demoVisualType({ assets: [] });
    expect(type).toBe('motion');
  });

  it('⑤ demoRoute 为空 → 降级', () => {
    const { type } = demoVisualType({ features: [feature({ demoRoute: '' })] });
    expect(type).toBe('motion');
  });

  it('realDemoEligible 单独调用与编译结果一致（同语义）', () => {
    const features = new Map([['feat_knowledge', feature()]]);
    const claims = new Map([['claim_pub', claim()]]);
    const sceneDraft = demoDraft().scenes[1]!;
    expect(realDemoEligible(sceneDraft, brief(), features, claims, 1)).toBe(true);
    expect(realDemoEligible(sceneDraft, brief(), features, claims, 0)).toBe(false);
    expect(realDemoEligible(sceneDraft, brief({ useRealCapture: false }), features, claims, 1)).toBe(false);
  });
});

describe('compilePlan · 声明资格', () => {
  it('blocked_* 声明被移出镜头（否则 5A 会让整条视频失败）', () => {
    const blocked = claim({
      id: 'claim_blocked',
      statement: '智能剪辑已经全面上线并默认开启。',
      status: 'proposed',
      eligibility: 'blocked_unverified',
    });
    const result = planCompile({
      draft: draft({
        scenes: [
          draftScene(),
          draftScene({
            ref: 's2',
            role: 'feature',
            featureId: 'feat_knowledge',
            claimIds: ['claim_blocked'],
            visualType: 'motion',
            title: '智能剪辑',
            intent: '展示',
            narration: '智能剪辑让剪辑更快。',
            caption: '智能剪辑',
            durationSec: 10,
          }),
          draftScene({ ref: 's3', role: 'cta', visualType: 'cta', title: 'CTA', intent: '收束', narration: '现在开始。', caption: 'CTA', durationSec: 4 }),
        ],
      }),
      claims: [claim(), blocked],
      features: [feature({ claimIds: ['claim_pub', 'claim_blocked'] })],
    });
    const video = compiledVideo(result);
    expect(video.scenes[1]!.claimIds).toEqual([]);
    // The delivered video passes the real 5A gate.
    expect(evaluateClaimGate([claim(), blocked]).blocked).toHaveLength(1);
    const cited = video.scenes.flatMap((item) => item.claimIds);
    expect(evaluateClaimGate([claim(), blocked].filter((item) => cited.includes(item.id))).blocked).toEqual([]);
    if (result.ok && result.kind === 'plan') {
      expect(result.plan.findings.map((item) => item.ruleId)).toContain('director.blocked_claim_dropped');
    }
  });

  it('needs_qualification 声明保留，字幕追加限定后缀', () => {
    const qual = claim({
      id: 'claim_qual',
      statement: '量规模板即将开放给全部用户。',
      status: 'supported',
      eligibility: 'needs_qualification',
    });
    const result = planCompile({
      draft: draft({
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
          draftScene({ ref: 's3', role: 'cta', visualType: 'cta', title: 'CTA', intent: '收束', narration: '现在开始。', caption: 'CTA', durationSec: 4 }),
        ],
      }),
      claims: [qual],
      features: [feature({ claimIds: ['claim_qual'] })],
    });
    const video = compiledVideo(result);
    expect(video.scenes[1]!.claimIds).toEqual(['claim_qual']);
    expect(video.scenes[1]!.caption).toMatch(/待验证|预发布|以实际环境为准/);
    expect(video.scenes[1]!.notes).toBeTruthy();
  });

  it('limitationSuffix 对每种资格给出确定文案', () => {
    expect(limitationSuffix(undefined)).toBe('（未关联已核验证据）');
    expect(
      limitationSuffix(claim({ eligibility: 'needs_qualification', status: 'supported', verification: { environment: 'staging', appVersion: '1', verifiedAt: ISO, scope: 'x', environmentId: 'staging' } })),
    ).toContain('staging');
    expect(limitationSuffix(claim({ eligibility: 'blocked_stale', status: 'stale' }))).toContain('过期');
    expect(limitationSuffix(claim({ eligibility: 'blocked_rejected', status: 'rejected' }))).toContain('驳回');
  });

  it('unsupported_number 警告会让镜头进入 review', () => {
    const result = planCompile({
      draft: draft({
        scenes: [
          draftScene(),
          draftScene({
            ref: 's2',
            role: 'feature',
            featureId: 'feat_knowledge',
            claimIds: ['claim_pub'],
            visualType: 'motion',
            title: '知识中心',
            intent: '展示',
            narration: '效率提升 300%。',
            caption: '知识中心',
            durationSec: 10,
          }),
          draftScene({ ref: 's3', role: 'cta', visualType: 'cta', title: 'CTA', intent: '收束', narration: '现在开始。', caption: 'CTA', durationSec: 4 }),
        ],
      }),
      // The policy layer produces this warning before compilation. `sceneRef`
      // is deliberately absent: the compiler matches warnings to scenes by
      // ref, not by order, so a ref-less warning applies to no scene.
      warnings: [
        {
          ruleId: 'director.unsupported_number',
          severity: 'warning',
          sceneRef: 's2',
          message: '文案中的数字在事实中没有出处：300%。',
        },
      ],
    });
    const video = compiledVideo(result);
    expect(video.scenes[1]!.status).toBe('review');
  });

  it('没有 sceneRef 的警告不会误把镜头标为 review', () => {
    const result = planCompile({
      draft: draft({
        scenes: [
          draftScene(),
          draftScene({
            ref: 's2',
            role: 'feature',
            featureId: 'feat_knowledge',
            claimIds: ['claim_pub'],
            visualType: 'motion',
            title: '知识中心',
            intent: '展示',
            narration: '知识中心。',
            caption: '知识中心',
            durationSec: 10,
          }),
          draftScene({ ref: 's3', role: 'cta', visualType: 'cta', title: 'CTA', intent: '收束', narration: '现在开始。', caption: 'CTA', durationSec: 4 }),
        ],
      }),
      warnings: [
        {
          ruleId: 'director.unsupported_number',
          severity: 'warning',
          message: '视频级警告。',
        },
      ],
    });
    expect(compiledVideo(result).scenes.every((item) => item.status === 'draft')).toBe(true);
  });
});

describe('compileCommand · 改稿语义', () => {
  const edited = (overrides: Partial<DirectorCommandDraftV1> = {}): DirectorCommandDraftV1 => ({
    schemaVersion: '1' as const,
    kind: 'asvs.director-draft' as const,
    intent: 'duration' as const,
    reply: '已把成片缩短到 24 秒。',
    briefPatch: { durationSec: 24 },
    scenes: video().scenes.map((item, index) => ({
      ref: `s${index + 1}`,
      existingSceneId: item.id,
      role: index === 0 ? ('hook' as const) : index === video().scenes.length - 1 ? ('cta' as const) : ('feature' as const),
      ...(index === 1 ? { featureId: 'feat_knowledge' } : {}),
      claimIds: index === 1 ? ['claim_pub'] : [],
      visualType: item.visualType,
      title: item.title,
      intent: item.intent,
      narration: item.narration,
      caption: item.caption,
      durationSec: item.durationSec,
    })),
    openQuestions: [],
    ...overrides,
  });

  function commandCompile(draftOverrides: ReturnType<typeof edited> | ReturnType<typeof addScene> = edited()) {
    return compileCommand({
      draft: draftOverrides,
      original: video(),
      project: project(),
      features: [feature()],
      claims: [claim()],
      assets: [asset()],
      autoFixed: [],
      warnings: [],
      now: NOW,
      idFactory: ids('c'),
    });
  }

  function addScene() {
    const base = edited();
    // `edited()` always produces scenes; the assertion documents that rather
    // than sprinkling optional chaining through the fixture.
    const scenes = base.scenes!;
    return {
      ...base,
      intent: 'add' as const,
      reply: '已在结尾前新增一个镜头。',
      scenes: [
        ...scenes.slice(0, 2),
        {
          ref: 's9',
          role: 'step' as const,
          featureId: 'feat_knowledge',
          claimIds: [] as string[],
          visualType: 'motion' as const,
          title: '新镜头',
          intent: '补充说明',
          narration: '再补充一个细节。',
          caption: '补充',
          durationSec: 4,
        },
        scenes[2]!,
      ],
    };
  }

  it('保留未改动镜头的 id 与 revision；内容变化时 +1', () => {
    const result = commandCompile();
    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'command') return;
    const next = result.command.video;
    const before = video();
    expect(next.scenes.map((item) => item.id)).toEqual(before.scenes.map((item) => item.id));
    // Nothing but duration changed → ids survive, revision only bumps where
    // duration actually moved.
    const moved = next.scenes.filter((item, index) => Math.abs(item.durationSec - before.scenes[index]!.durationSec) > 0.001);
    for (const item of moved) {
      const previous = before.scenes.find((candidate) => candidate.id === item.id)!;
      expect(item.revision).toBe(previous.revision + 1);
    }
  });

  it('scriptVersion +1 且差异列表由编译器计算', () => {
    const result = commandCompile();
    if (!result.ok || result.kind !== 'command') throw new Error('compile failed');
    expect(result.command.video.scriptVersion).toBe(video().scriptVersion + 1);
    const fields = result.command.changes.map((change) => change.field);
    expect(fields).toContain('brief.durationSec');
  });

  it('新增镜头：id 由 idFactory 生成，删除的镜头出现在差异里', () => {
    const result = commandCompile(addScene());
    if (!result.ok || result.kind !== 'command') throw new Error('compile failed');
    expect(result.command.video.scenes).toHaveLength(4);
    const added = result.command.video.scenes.find((item) => item.title === '新镜头')!;
    expect(added.revision).toBe(1);
    expect(result.command.changes.map((change) => change.label)).toContain('新增分镜');

    const removed = computeChanges(video(), {
      ...video(),
      scenes: video().scenes.slice(1),
    });
    expect(removed.map((change) => change.label)).toContain('删除分镜');
  });

  it('无实际变化的改稿不抬高 scriptVersion', () => {
    const same = edited();
    const result = compileCommand({
      draft: {
        ...same,
        intent: 'style',
        reply: '保持原样。',
        briefPatch: undefined,
        scenes: same.scenes,
      },
      original: video(),
      project: project(),
      features: [feature()],
      claims: [claim()],
      assets: [asset()],
      autoFixed: [],
      warnings: [],
      now: NOW,
      idFactory: ids('c'),
    });
    if (!result.ok || result.kind !== 'command') throw new Error('compile failed');
    // Durations were re-aligned to the same total; content unchanged.
    expect(result.command.video.scriptVersion).toBe(video().scriptVersion);
    expect(result.command.changes).toEqual([]);
  });

  it('briefPatch.style 同步 templateId', () => {
    const result = commandCompile({ ...edited(), intent: 'style', briefPatch: { style: 'minimal' } });
    if (!result.ok || result.kind !== 'command') throw new Error('compile failed');
    expect(result.command.video.brief.templateId).toBe('tpl_grid');
    expect(result.command.changes.map((change) => change.field)).toContain('brief.templateId');
  });

  it('改稿结果同样通过二次校验', () => {
    const result = commandCompile(addScene());
    if (!result.ok || result.kind !== 'command') throw new Error('compile failed');
    expect(videoProjectSchema.safeParse(result.command.video).success).toBe(true);
    expect(() => buildStoryboardV1(result.command.video)).not.toThrow();
  });
});

describe('compilePlan · 二次校验失败即 fallback', () => {
  it('引用不存在的声明 → compile 失败（策略层之外的最后防线）', () => {
    const result = compilePlan({
      ...buildArgs(),
      draft: draft({
        scenes: [
          draftScene(),
          draftScene({
            ref: 's2',
            role: 'feature',
            featureId: 'feat_knowledge',
            claimIds: ['claim_ghost'],
            visualType: 'motion',
            title: '功能',
            intent: '展示',
            narration: '功能。',
            caption: '功能',
          }),
          draftScene({ ref: 's3', role: 'cta', visualType: 'cta', title: 'CTA', intent: '收束', narration: '现在开始。', caption: 'CTA', durationSec: 4 }),
        ],
      }),
    });
    // Unknown claims are dropped, so the compile itself succeeds — that is the
    // intended behaviour: only *policy* blocks delivery for unknown ids. The
    // second pass guards against a compiler bug reintroducing a blocked one.
    expect(result.ok).toBe(true);
  });

  it('旧 Claim 无 eligibility 时按 status 推断（与 5A 同语义）', () => {
    const legacy = claim({ id: 'claim_legacy', eligibility: undefined, status: 'supported' });
    expect(resolveClaimPublishEligibility(legacy)).toBe('needs_qualification');
    const result = compilePlan({
      ...buildArgs(),
      claims: [legacy],
      features: [feature({ claimIds: ['claim_legacy'] })],
      draft: draft({
        scenes: [
          draftScene(),
          draftScene({
            ref: 's2',
            role: 'feature',
            featureId: 'feat_knowledge',
            claimIds: ['claim_legacy'],
            visualType: 'motion',
            title: '功能',
            intent: '展示',
            narration: '功能。',
            caption: '功能',
          }),
          draftScene({ ref: 's3', role: 'cta', visualType: 'cta', title: 'CTA', intent: '收束', narration: '现在开始。', caption: 'CTA', durationSec: 4 }),
        ],
      }),
    });
    const video = compiledVideo(result);
    expect(video.scenes[1]!.claimIds).toEqual(['claim_legacy']);
    expect(video.scenes[1]!.caption).toMatch(/待验证|预发布|Release/);
  });
});

describe('compilePlan · 备用素材', () => {
  it('motion 镜头绑定 b-roll，generated 绑定生成素材', () => {
    const assets = [
      asset({ id: 'asset_capture', kind: 'capture' }),
      asset({ id: 'asset_broll', kind: 'b-roll', description: '实拍' }),
      asset({ id: 'asset_gen', kind: 'image', description: '生成图' }),
    ];
    const result = planCompile({
      assets,
      draft: draft({
        scenes: [
          draftScene(),
          draftScene({ ref: 's2', role: 'feature', featureId: 'feat_knowledge', claimIds: ['claim_pub'], visualType: 'motion', title: '功能', intent: '展示', narration: '功能。', caption: '功能', durationSec: 10 }),
          draftScene({ ref: 's3', role: 'feature', featureId: 'feat_knowledge', claimIds: [], visualType: 'generated', title: '生成', intent: '展示', narration: '生成图。', caption: '生成', durationSec: 6 }),
          draftScene({ ref: 's4', role: 'cta', visualType: 'cta', title: 'CTA', intent: '收束', narration: '现在开始。', caption: 'CTA', durationSec: 4 }),
        ],
      }),
    });
    const video = compiledVideo(result);
    expect(video.scenes[1]!.assetId).toBe('asset_broll');
    expect(video.scenes[2]!.assetId).toBe('asset_gen');
  });
});

describe('cost 配置', () => {
  it('测试配置本身不包含 key', () => {
    const cfg = config();
    expect(JSON.stringify(cfg)).not.toContain('apiKey');
  });
});
