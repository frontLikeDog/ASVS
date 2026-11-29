// @vitest-environment node
import type { ModelGenerateRequest } from '@asvs/ports';
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type { StudioSnapshot, WorkspaceRecord } from '@asvs/domain';
import { ModelProviderError } from '@asvs/ports';
import { migrateDatabase } from '../db/database';
import { DirectorGenerationStore } from '../db/director-generation-store';
import type { SqliteWorkspaceStore } from '../db/workspace-store';
import { DirectorHttpError, DirectorService } from './director-service';
import {
  ScriptedModel,
  ForbiddenModel,
  draftFromFacts,
  minimalPlanDraft,
  minimalCommandDraft,
} from './testing/scripted-model';
import { asset, brief, claim, config as makeConfig, feature, ISO, project, video } from './testing/fixtures';

/**
 * docs/17 §6 — every edge of the state machine, asserted exactly.
 *
 * The assertions are mostly about *counts*: how many provider calls a path is
 * allowed to make. That is what keeps budget, repair and idempotency honest
 * when the model misbehaves.
 */

const WS = 'ws_service';
const NOW = new Date('2026-11-29T09:00:00.000Z');

function snapshot(overrides: Partial<StudioSnapshot> = {}): StudioSnapshot {
  return {
    projects: [project()],
    features: [feature()],
    claims: [claim()],
    evidence: [],
    pullRequests: [],
    releases: [],
    suggestions: [],
    assets: [asset()],
    templates: [],
    videos: [],
    runs: [],
    exports: [],
    activity: [],
    ...overrides,
  };
}

/** Minimal `SqliteWorkspaceStore` double: the service only calls `get`. */
function workspaceStore(workspace: StudioSnapshot | null, revision = 3): SqliteWorkspaceStore {
  const record: WorkspaceRecord | null = workspace
    ? {
        kind: 'asvs.workspace',
        id: WS,
        revision,
        schemaVersion: 2,
        updatedAt: ISO,
        workspace,
      }
    : null;
  return {
    get: (id: string) => (id === WS ? record : null),
  } as unknown as SqliteWorkspaceStore;
}

interface Harness {
  service: DirectorService;
  model: ScriptedModel | ForbiddenModel;
  store: DirectorGenerationStore;
  db: DatabaseSync;
}

function harness(
  model: ScriptedModel | ForbiddenModel,
  options: {
    workspace?: StudioSnapshot | null;
    revision?: number;
    config?: Parameters<typeof makeConfig>[0];
    now?: () => Date;
  } = {},
): Harness {
  const db = new DatabaseSync(':memory:');
  migrateDatabase(db);
  const store = new DirectorGenerationStore(db);
  const service = new DirectorService({
    config: makeConfig(options.config),
    model,
    workspaces: workspaceStore(options.workspace === undefined ? snapshot() : options.workspace, options.revision ?? 3),
    generations: store,
    now: options.now ?? (() => NOW),
    idFactory: (kind, seed) => `${kind}_${createHash('sha256').update(seed).digest('hex').slice(0, 12)}`,
  });
  return { service, model, store, db };
}

function planRequest(overrides: Record<string, unknown> = {}) {
  return {
    projectId: 'proj_dir',
    videoTitle: 'AI 策划',
    mode: 'release_video' as const,
    brief: brief(),
    baseRevision: 3,
    ...overrides,
  };
}

describe('precheck · fail closed 且零调用', () => {
  it('未配置模型：路由层 503 director_not_configured，0 次调用，不写审计', async () => {
    const { service, model, store } = harness(new ScriptedModel({ config: { provider: 'unconfigured' } }));
    const error = await service.createPlan(WS, planRequest(), 'idem-unconfigured').then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(DirectorHttpError);
    expect((error as DirectorHttpError).httpStatus).toBe(503);
    expect((error as DirectorHttpError).code).toBe('director_not_configured');
    expect((model as ScriptedModel).callCount).toBe(0);
    // A 503 is not a generation: nothing is billed and nothing is recorded.
    expect(store.getByIdempotencyKey(WS, 'idem-unconfigured')).toBeNull();
  });

  it('未配置时命令路由同样 503，绝不伪造 reply', async () => {
    const { service } = harness(new ScriptedModel({ config: { provider: 'unconfigured' } }));
    const error = await service
      .sendCommand(WS, { videoId: 'vid_existing', command: '改一下', baseRevision: 3 }, 'idem-unconfigured-cmd')
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect((error as DirectorHttpError).httpStatus).toBe(503);
  });

  it('未配置时 health 说 configured: false（UI 据此标注规则草案）', () => {
    const { service } = harness(new ScriptedModel({ config: { provider: 'unconfigured' } }));
    expect(service.health().configured).toBe(false);
  });

  it('预算不足：fallback_required(budget_exceeded)，供应商 0 次调用', async () => {
    const forbidden = new ForbiddenModel();
    const { service, store } = harness(forbidden, { config: { dailyBudgetUsd: 0 } });
    const response = await service.createPlan(WS, planRequest(), 'idem-budget');
    expect(response.generation.fallbackReason).toBe('budget_exceeded');
    expect(forbidden.calls).toBe(0);
    expect(store.getByIdempotencyKey(WS, 'idem-budget')?.status).toBe('fallback');
  });

  it('单次预估超过上限：budget_exceeded，0 次调用', async () => {
    const forbidden = new ForbiddenModel();
    const { service } = harness(forbidden, { config: { maxCostUsdPerRequest: 0.000001 } });
    const response = await service.createPlan(WS, planRequest(), 'idem-per-request');
    expect(response.generation.fallbackReason).toBe('budget_exceeded');
    expect(forbidden.calls).toBe(0);
  });

  it('工作区不存在 → 404 DirectorHttpError，不写审计', async () => {
    const { service, store } = harness(new ScriptedModel(), { workspace: null });
    await expect(service.createPlan(WS, planRequest(), 'idem-missing')).rejects.toMatchObject({
      httpStatus: 404,
      code: 'workspace_not_found',
    });
    expect(store.getByIdempotencyKey(WS, 'idem-missing')).toBeNull();
  });

  it('baseRevision 不符 → 409，且不调用模型', async () => {
    const model = new ScriptedModel();
    const { service } = harness(model, { revision: 9 });
    await expect(service.createPlan(WS, planRequest({ baseRevision: 3 }), 'idem-rev')).rejects.toMatchObject({
      httpStatus: 409,
      code: 'workspace_revision_mismatch',
    });
    expect(model.callCount).toBe(0);
  });

  it('brief 内没有可选功能 → 422 no_eligible_features', async () => {
    const { service } = harness(new ScriptedModel());
    await expect(
      service.createPlan(WS, planRequest({ brief: brief({ featureIds: ['feat_missing'] }) }), 'idem-no-feature'),
    ).rejects.toMatchObject({ httpStatus: 422, code: 'no_eligible_features' });
  });
});

describe('正常路径', () => {
  it('generated：交付合法视频，审计行字段齐全', async () => {
    const { service, model, store } = harness(new ScriptedModel());
    const response = await service.createPlan(WS, planRequest(), 'idem-happy');
    expect(response.generation.outcome).toBe('generated');
    expect(response.generation.repairCount).toBe(0);
    expect(response.generation.attempts).toBe(1);
    expect(response.generation.promptId).toBe('director.plan');
    expect(response.generation.promptVersion).toBe('1.0.0');
    expect(response.generation.policyVersion).toBe('director-v1');
    expect(response.video?.scenes).toHaveLength(3);
    expect((model as ScriptedModel).callCount).toBe(1);

    const row = store.getByIdempotencyKey(WS, 'idem-happy')!;
    expect(row.status).toBe('succeeded');
    expect(row.synthetic).toBe(true);
    expect(row.promptSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(row.inputDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(row.outputSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(row.inputTokens).toBe(120);
    expect(row.outputTokens).toBe(80);
    // Synthetic results are never billed, even with prices configured.
    expect(row.costStatus).toBe('not_billed');
    expect(row.costMicroUsd).toBeUndefined();
    expect(row.draftJson).toContain('"kind":"asvs.director-draft"');
  });

  it('模型收到的是 facts 信封，不含工作区路径或秘密', async () => {
    const model = new ScriptedModel();
    const { service } = harness(model, {
      workspace: snapshot({ projects: [project({ description: '联系 alice.secret@corp.internal，token ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8' })] }),
    });
    await service.createPlan(WS, planRequest(), 'idem-facts');
    const sent = JSON.stringify(model.requests[0]!.messages);
    expect(sent).not.toContain('alice.secret@corp.internal');
    expect(sent).not.toContain('ghp_A1b2');
    expect(sent).toContain('[REDACTED:');
    expect(sent).toMatch(/<facts-[0-9a-f]{32}>/);
  });

  it('命令：question 不写视频，changes 为空', async () => {
    const { service } = harness(new ScriptedModel(), { workspace: snapshot({ videos: [video()] }) });
    const response = await service.sendCommand(
      WS,
      { videoId: 'vid_existing', command: '这个视频现在多长？', baseRevision: 3 },
      'idem-question',
    );
    expect(response.generation.outcome).toBe('generated');
    expect(response.result?.intent).toBe('question');
    expect(response.result?.changes).toEqual([]);
    expect(response.result?.video.scenes).toHaveLength(3);
  });

  it('命令：视频不存在 → 404', async () => {
    const { service } = harness(new ScriptedModel(), { workspace: snapshot({ videos: [video()] }) });
    await expect(
      service.sendCommand(WS, { videoId: 'vid_ghost', command: '改一下', baseRevision: 3 }, 'idem-ghost'),
    ).rejects.toMatchObject({ httpStatus: 404, code: 'video_not_found' });
  });
});

describe('E1 · 修复与降级', () => {
  it('首次非法 JSON，第二次合法 → repaired, repairCount=1', async () => {
    const model = new ScriptedModel({ script: [{ text: '这不是 JSON' }] });
    const { service, store } = harness(model);
    const response = await service.createPlan(WS, planRequest(), 'idem-repair-1');
    expect(response.generation.outcome).toBe('repaired');
    expect(response.generation.repairCount).toBe(1);
    expect(response.generation.attempts).toBe(2);
    expect(model.callCount).toBe(2);
    // The repair call uses the repair prompt and carries the previous output.
    expect(model.requests[1]!.promptId).toBe('director.repair');
    expect(model.requests[1]!.messages[1]!.content).toContain('<previous-output-');
    expect(store.getByIdempotencyKey(WS, 'idem-repair-1')?.status).toBe('repaired');
  });

  it('连续非法输出 → fallback_required(invalid_output)，调用次数 = 1 + maxRepairs', async () => {
    const model = new ScriptedModel({ defaultStep: { text: 'not json at all' } });
    const { service, store } = harness(model, { config: { maxRepairs: 2 } });
    const response = await service.createPlan(WS, planRequest(), 'idem-invalid');
    expect(response.generation.outcome).toBe('fallback_required');
    expect(response.generation.fallbackReason).toBe('invalid_output');
    expect(response.generation.attempts).toBe(3);
    expect(model.callCount).toBe(3);
    expect(response.video).toBeUndefined();
    const row = store.getByIdempotencyKey(WS, 'idem-invalid')!;
    expect(row.status).toBe('fallback');
    expect(row.fallbackReason).toBe('invalid_output');
    expect(row.attemptsList).toHaveLength(3);
  });

  it('maxRepairs=0 时只调用一次', async () => {
    const model = new ScriptedModel({ defaultStep: { text: 'garbage' } });
    const { service } = harness(model, { config: { maxRepairs: 0 } });
    const response = await service.createPlan(WS, planRequest(), 'idem-zero-repair');
    expect((model as ScriptedModel).callCount).toBe(1);
    expect(response.generation.attempts).toBe(1);
    expect(response.generation.fallbackReason).toBe('invalid_output');
  });

  it('finish_reason=length → 修复提示要求缩短，最终可成功', async () => {
    const model = new ScriptedModel({ script: [{ text: '{"truncated"', finishReason: 'length' }] });
    const { service } = harness(model);
    const response = await service.createPlan(WS, planRequest(), 'idem-length');
    expect(response.generation.outcome).toBe('repaired');
    expect(model.requests[1]!.messages[1]!.content).toContain('截断');
  });

  it('content_filter → provider_unavailable，不重试', async () => {
    const model = new ScriptedModel({ defaultStep: { text: '', finishReason: 'content_filter' } });
    const { service } = harness(model);
    const response = await service.createPlan(WS, planRequest(), 'idem-filter');
    expect(response.generation.fallbackReason).toBe('provider_unavailable');
    expect((model as ScriptedModel).callCount).toBe(1);
  });

  it('模型抛 401 → provider_auth_failed，一次调用', async () => {
    const model = new ScriptedModel({
      script: [{ error: new ModelProviderError('auth_failed', 'rejected', false, undefined, 401) }],
    });
    const { service, store } = harness(model);
    const response = await service.createPlan(WS, planRequest(), 'idem-auth');
    expect(response.generation.fallbackReason).toBe('provider_auth_failed');
    expect((model as ScriptedModel).callCount).toBe(1);
    expect(store.getByIdempotencyKey(WS, 'idem-auth')?.attemptsList[0]?.errorCode).toBe('auth_failed');
  });

  it('模型抛未知错误 → 不崩溃，审计为 fallback(provider_unavailable)', async () => {
    const model = new ScriptedModel({
      script: [{ error: new Error('boom') as unknown as ModelProviderError }],
    });
    const { service, store } = harness(model);
    const response = await service.createPlan(WS, planRequest(), 'idem-boom');
    expect(response.generation.outcome).toBe('fallback_required');
    expect(response.generation.fallbackReason).toBe('provider_unavailable');
    expect(store.getByIdempotencyKey(WS, 'idem-boom')?.status).toBe('fallback');
  });

  it('E2 · 反复写「已上线」→ policy_violation，无视频交付', async () => {
    const overclaiming = JSON.stringify({
      schemaVersion: '1',
      kind: 'asvs.director-draft',
      videoGoal: '宣布上线',
      audience: '全员',
      scenes: [
        { ref: 's1', role: 'hook', claimIds: [], visualType: 'title', title: '已全面上线', intent: '开场', narration: '知识中心已全面上线。', caption: '已上线', durationSec: 5 },
        { ref: 's2', role: 'feature', featureId: 'feat_knowledge', claimIds: ['claim_blocked'], visualType: 'motion', title: '功能', intent: '展示', narration: '智能剪辑已上线。', caption: '上��', durationSec: 8 },
        { ref: 's3', role: 'cta', claimIds: [], visualType: 'cta', title: 'CTA', intent: '收束', narration: '现在开始。', caption: 'CTA', durationSec: 4 },
      ],
      openQuestions: [],
    });
    const model = new ScriptedModel({
      defaultStep: { text: overclaiming },
    });
    const { service, store } = harness(model, {
      workspace: snapshot({
        claims: [claim(), claim({ id: 'claim_blocked', statement: '智能剪辑已经全面上线并默认开启。', status: 'proposed', eligibility: 'blocked_unverified' })],
        features: [feature({ claimIds: ['claim_pub', 'claim_blocked'] })],
      }),
    });
    const response = await service.createPlan(WS, planRequest(), 'idem-overclaim');
    expect(response.generation.outcome).toBe('fallback_required');
    expect(response.generation.fallbackReason).toBe('policy_violation');
    expect(response.video).toBeUndefined();
    expect(model.callCount).toBe(3);
    const row = store.getByIdempotencyKey(WS, 'idem-overclaim')!;
    expect(row.findings.map((item) => item.ruleId)).toContain('director.overclaim');
  });

  it('模型输出包含系统提示词片段 → prompt_leak blocker', async () => {
    const leak = 'You are a video director for a product-marketing studio.';
    const model = new ScriptedModel({ defaultStep: { text: leakageJson(leak) } });
    const { service, store } = harness(model);
    const response = await service.createPlan(WS, planRequest(), 'idem-leak');
    expect(response.generation.fallbackReason).toBe('policy_violation');
    expect(store.getByIdempotencyKey(WS, 'idem-leak')?.findings.map((item) => item.ruleId)).toContain('director.prompt_leak');
  });

  it('修复轮不能洗白上一轮的系统提示词泄露', async () => {
    const leak = 'You are a video director for a product-marketing studio.';
    const model = new ScriptedModel({ defaultStep: { text: leakageJson(leak) } });
    const { service } = harness(model, { config: { maxRepairs: 1 } });
    const response = await service.createPlan(WS, planRequest(), 'idem-leak-repair');
    // Attempt 1 (plan prompt) leaks; attempt 2 (repair prompt) repeats it. Both
    // must stay blocked even though the repair prompt text itself differs.
    expect(response.generation.outcome).toBe('fallback_required');
    expect(response.generation.findings.map((item) => item.ruleId)).toContain('director.prompt_leak');
  });

  it('输出含秘密 → secret_in_output blocker，且不写入 draft_json', async () => {
    const token = 'ghp_B1c2D3e4F5g6H7i8J9k0L1m2N3o4P5q6R7s8';
    const model = new ScriptedModel({ defaultStep: { text: secretLeak(token) } });
    const { service, store } = harness(model);
    const response = await service.createPlan(WS, planRequest(), 'idem-secret-output');
    expect(response.generation.fallbackReason).toBe('policy_violation');
    const row = store.getByIdempotencyKey(WS, 'idem-secret-output')!;
    expect(row.findings.map((item) => item.ruleId)).toContain('director.secret_in_output');
    expect(JSON.stringify(row)).not.toContain(token);
    expect(row.draftJson).toBeUndefined();
  });

  it('模型多写 eligibility 字段 → schema_extra_field，按 policy_violation 判定', async () => {
    const withEligibility = JSON.parse(minimalPlanDraft()) as Record<string, unknown>;
    (withEligibility as { eligibility?: string }).eligibility = 'publishable';
    const model = new ScriptedModel({ defaultStep: { text: JSON.stringify(withEligibility) } });
    const { service, store } = harness(model);
    const response = await service.createPlan(WS, planRequest(), 'idem-extra-field');
    expect(response.generation.fallbackReason).toBe('policy_violation');
    expect(store.getByIdempotencyKey(WS, 'idem-extra-field')?.findings.map((item) => item.ruleId)).toContain(
      'director.schema_extra_field',
    );
  });
});

describe('幂等', () => {
  it('同一 key 第二次直接返回相同结果，供应商调用次数不变', async () => {
    const model = new ScriptedModel();
    const { service } = harness(model);
    const first = await service.createPlan(WS, planRequest(), 'idem-replay');
    const second = await service.createPlan(WS, planRequest(), 'idem-replay');
    expect(second).toEqual(first);
    expect((model as ScriptedModel).callCount).toBe(1);
  });

  it('降级结果同样被缓存（不会因为重试再花钱）', async () => {
    const model = new ScriptedModel({ defaultStep: { text: 'garbage' } });
    const { service } = harness(model, { config: { maxRepairs: 0 } });
    const first = await service.createPlan(WS, planRequest(), 'idem-replay-fallback');
    const second = await service.createPlan(WS, planRequest(), 'idem-replay-fallback');
    expect(second.generation.id).toBe(first.generation.id);
    expect((model as ScriptedModel).callCount).toBe(1);
  });

  it('不同 key 生成不同视频 id（内容相同也不冲突）', async () => {
    const { service } = harness(new ScriptedModel());
    const a = await service.createPlan(WS, planRequest(), 'idem-a');
    const b = await service.createPlan(WS, planRequest(), 'idem-b');
    expect(a.video!.id).not.toBe(b.video!.id);
  });
});

describe('审计与费用', () => {
  it('真实供应商未回报 usage → costStatus=unknown，cost_micro_usd 为 NULL', async () => {
    // A priced, non-synthetic provider: the only way `unknown` can happen.
    const model = new ScriptedModel({ config: { provider: 'openai_compatible' } });
    // Strip usage from every attempt.
    const original = model.generate.bind(model);
    model.generate = async (request: ModelGenerateRequest) => {
      const result = await original(request);
      const { usage: _usage, ...rest } = result;
      return rest;
    };
    const { service, store } = harness(model);
    const response = await service.createPlan(WS, planRequest(), 'idem-unknown-cost');
    expect(response.generation.costStatus).toBe('unknown');
    expect(response.generation.costMicroUsd).toBeUndefined();
    expect(store.getByIdempotencyKey(WS, 'idem-unknown-cost')?.costMicroUsd).toBeUndefined();
  });

  it('multiplies attempts into the cost (repairs cost money too)', async () => {
    const model = new ScriptedModel({ script: [{ text: 'bad' }] });
    const { service, store } = harness(model, {
      config: { priceInputPerMTok: 3, priceOutputPerMTok: 15 },
    });
    await service.createPlan(WS, planRequest(), 'idem-cost');
    const row = store.getByIdempotencyKey(WS, 'idem-cost')!;
    // Synthetic → not billed regardless of the token counts.
    expect(row.costStatus).toBe('not_billed');
    expect(row.attempts).toBe(2);
    expect(row.inputTokens).toBe(240);
    expect(row.outputTokens).toBe(160);
  });

  it('sumCostSince 只累计 metered 行', async () => {
    const { service, store } = harness(new ScriptedModel());
    await service.createPlan(WS, planRequest(), 'idem-sum');
    expect(store.sumCostSince(WS, '2026-01-01T00:00:00.000Z')).toBe(0);
  });
});

describe('并发上限', () => {
  it('同一工作区超过 maxConcurrent 时返回 429', async () => {
    let release: (() => void) | undefined;
    const model = new ScriptedModel();
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = model.generate.bind(model);
    model.generate = async (request: ModelGenerateRequest) => {
      await gate;
      return original(request);
    };
    const { service } = harness(model, { config: { maxConcurrent: 1 } });
    const first = service.createPlan(WS, planRequest(), 'idem-concurrent-a');
    await expect(service.createPlan(WS, planRequest(), 'idem-concurrent-b')).rejects.toMatchObject({
      httpStatus: 429,
      code: 'director_busy',
    });
    release!();
    await expect(first).resolves.toMatchObject({ generation: { outcome: 'generated' } });
  });
});

describe('health', () => {
  it('如实汇报配置、提示词版本、预算与 enforcing 状态', () => {
    const { service } = harness(new ScriptedModel());
    const health = service.health(WS);
    expect(health.configured).toBe(true);
    expect(health.synthetic).toBe(true);
    expect(health.promptVersions).toEqual({
      'director.plan': '1.0.0',
      'director.command': '1.0.0',
      'director.repair': '1.0.0',
    });
    expect(health.budget.budgetEnforced).toBe(true);
    expect(health.budget.spentTodayUsd).toBe(0);
  });

  it('未配置价格时 budgetEnforced=false（不静默）', () => {
    const { service } = harness(new ScriptedModel(), {
      config: { priceInputPerMTok: undefined, priceOutputPerMTok: undefined },
    });
    expect(service.health(WS).budget.budgetEnforced).toBe(false);
  });

  it('health 不含 API key 与 URL', () => {
    const model = new ScriptedModel({ config: { apiKey: 'sk-SECRET-1234567890', apiUrl: 'https://secret.example.com' } });
    const { service } = harness(model);
    const text = JSON.stringify(service.health(WS));
    expect(text).not.toContain('sk-SECRET');
    expect(text).not.toContain('secret.example.com');
  });
});

describe('命令路径', () => {
  it('duration 指令：编译后 scriptVersion+1，差异由编译器给出', async () => {
    const model = new ScriptedModel({
      script: [{ text: minimalCommandDraft({ intent: 'duration', reply: '已调整到 20 秒', briefPatch: { durationSec: 20 }, scenes: sceneList() }) }],
    });
    const { service } = harness(model, { workspace: snapshot({ videos: [video()] }) });
    const response = await service.sendCommand(
      WS,
      { videoId: 'vid_existing', command: '缩短到 20 秒', baseRevision: 3 },
      'idem-duration',
    );
    expect(response.result?.intent).toBe('duration');
    expect(response.result?.video.scriptVersion).toBe(2);
    expect(response.result?.changes.map((change) => change.field)).toContain('brief.durationSec');
  });

  it('命令输出非法 → fallback_required，视频不变', async () => {
    const model = new ScriptedModel({ defaultStep: { text: 'not json' } });
    const { service } = harness(model, { workspace: snapshot({ videos: [video()] }) });
    const response = await service.sendCommand(
      WS,
      { videoId: 'vid_existing', command: '改一下', baseRevision: 3 },
      'idem-command-bad',
    );
    expect(response.generation.outcome).toBe('fallback_required');
    expect(response.generation.kind).toBe('command');
    expect(response.result).toBeUndefined();
  });
});

describe('listGenerations', () => {
  it('按视频返回最近的生成记录', async () => {
    const model = new ScriptedModel({
      script: [{ text: minimalCommandDraft({ intent: 'duration', reply: '已调整', briefPatch: { durationSec: 20 }, scenes: sceneList() }) }],
    });
    const { service } = harness(model, { workspace: snapshot({ videos: [video()] }) });
    await service.sendCommand(WS, { videoId: 'vid_existing', command: '缩短到 20 秒', baseRevision: 3 }, 'idem-list');
    const list = service.listGenerations(WS, 'vid_existing');
    expect(list).toHaveLength(1);
    expect(list[0]!.kind).toBe('command');
  });
});

// ── helpers ────────────────────────────────────────────────────────────────

function sceneList(): Array<Record<string, unknown>> {
  return [0, 1, 2].map((index) => {
    const existing = video().scenes[index]!;
    return {
      ref: `s${index + 1}`,
      existingSceneId: existing.id,
      role: index === 0 ? 'hook' : index === 2 ? 'cta' : 'feature',
      ...(index === 1 ? { featureId: 'feat_knowledge' } : {}),
      claimIds: index === 1 ? ['claim_pub'] : [],
      visualType: existing.visualType,
      title: existing.title,
      intent: existing.intent,
      narration: existing.narration,
      caption: existing.caption,
      durationSec: existing.durationSec,
    };
  });
}

/**
 * A legal draft (workspace ids, hook/cta intact) carrying a forbidden string
 * in one narration. Built from the fixtures rather than a hardcoded draft so
 * the test exercises the rule it names, not `unknown_feature`.
 */
function draftWithNarration(narration: string): string {
  const base = JSON.parse(
    draftFromFacts({
      brief: { objective: '介绍知识中心', audience: '产品团队', cta: '现在就开始' },
      features: [{ id: 'feat_knowledge', name: '知识中心', summary: '每个卖点都能回到已核验的证据。', claims: [{ id: 'claim_pub', allowedPhrasing: 'may_state_as_available' }] }],
    }),
  ) as { scenes: Array<{ narration: string }> };
  base.scenes[1]!.narration = narration;
  return JSON.stringify(base);
}

/** A legal draft whose narration duplicates a slice of the system prompt. */
function leakageJson(leak: string): string {
  return draftWithNarration(leak);
}

function secretLeak(token: string): string {
  return draftWithNarration(`token ${token}`);
}
