import { type DirectorCommandResponseV1, type DirectorHealthV1, type DirectorPlanResponseV1 } from '@asvs/domain/director';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {

  VideoProject,
} from '@asvs/domain';
import type { DirectorClientPort } from '@asvs/ports';
import {
  createVideoWithDirector,
  getDirectorAvailability,
  resetDirectorAvailabilityCache,
  sendDirectorCommandRemote,
} from './director-actions';
import { configureDirectorClient, resetDirectorClient } from './director';
import { directorSourceLabel } from './director-source';
import { useStudioStore } from './studio-store';
import { useWorkspaceSyncStore } from './workspace-sync-store';

/**
 * docs/17 §10.1 — the browser half of 5E.
 *
 * The single property every test here protects is *honesty of the label*: the
 * rules draft is never presented as AI, an unreachable server is never
 * presented as a configured one, and a model that failed validation produces
 * `rules_fallback` with the reason, not silence.
 */

const ISO = '2026-11-29T10:00:00.000Z';
const WORKSPACE_ID = 'ws_demo';

function health(overrides: Partial<DirectorHealthV1> = {}): DirectorHealthV1 {
  return {
    configured: true,
    provider: 'openai_compatible',
    model: 'gpt-x',
    synthetic: false,
    jsonMode: 'json_schema',
    promptVersions: { 'director.plan': '1.0.0', 'director.command': '1.0.0' },
    policyVersion: 'director-v1',
    budget: { perRequestUsd: 0.5, dailyUsd: 5, budgetEnforced: true },
    ...overrides,
  };
}

function compiledVideo(): VideoProject {
  const state = useStudioStore.getState();
  const project = state.projects[0]!;
  return {
    id: 'vid_ai_compiled',
    projectId: project.id,
    title: 'AI 策划的视频',
    mode: 'release_video',
    stage: 'script_review',
    fps: 30,
    brief: {
      objective: '介绍更新',
      audience: '团队',
      featureIds: [],
      durationSec: 20,
      aspect: '16:9',
      language: 'zh-CN',
      tone: 'confident',
      style: 'editorial',
      templateId: 'tpl_signal',
      useRealCapture: false,
      useGeneratedVisuals: false,
      cta: '现在开始',
      bannedPhrases: [],
    },
    scenes: [
      {
        id: 'scene_hook',
        order: 0,
        revision: 1,
        title: '开场',
        intent: '建立注意力',
        narration: '这是一次更新。',
        caption: '更新',
        durationSec: 5,
        visualType: 'title',
        templateId: 'tpl_signal',
        claimIds: [],
        status: 'draft',
        look: 'clean',
        brightness: 1,
        vignette: false,
      },
    ],
    directorMessages: [],
    scriptVersion: 1,
    createdAt: ISO,
    updatedAt: ISO,
    demo: false,
  };
}

function planResponse(overrides: Partial<DirectorPlanResponseV1> = {}): DirectorPlanResponseV1 {
  return {
    generation: {
      id: 'dgen_plan0001',
      kind: 'plan',
      outcome: 'generated',
      provider: 'openai_compatible',
      model: 'gpt-x',
      synthetic: false,
      promptId: 'director.plan',
      promptVersion: '1.0.0',
      policyVersion: 'director-v1',
      attempts: 1,
      repairCount: 0,
      costStatus: 'unknown',
      latencyMs: 900,
      findings: [],
      openQuestions: [],
      createdAt: ISO,
    },
    video: compiledVideo(),
    ...overrides,
  };
}

function stub(overrides: Partial<DirectorClientPort> = {}): DirectorClientPort {
  return {
    health: vi.fn(async () => health()),
    createPlan: vi.fn(async () => planResponse()),
    sendCommand: vi.fn(),
    listGenerations: vi.fn(async () => []),
    ...overrides,
  };
}

function enableSync(enabled = true, remoteRevision = 7): void {
  useWorkspaceSyncStore.setState({
    config: { enabled, baseUrl: '/api', workspaceId: WORKSPACE_ID },
    phase: enabled ? 'synced' : 'disabled',
    remoteRevision,
  });
}

const CREATE_INPUT = () => {
  const state = useStudioStore.getState();
  const project = state.projects[0]!;
  const feature = state.features.find((item) => item.projectId === project.id)!;
  // The rules path refuses a brief with no features ("至少选择一个功能…"), so
  // the fallback tests must hand it a real one — otherwise they would be
  // asserting on a validation error instead of on the fallback.
  return {
    projectId: project.id,
    title: '新视频',
    mode: 'release_video' as const,
    brief: { ...compiledVideo().brief, featureIds: [feature.id] },
  };
};

beforeEach(() => {
  localStorage.clear();
  useStudioStore.getState().resetDemoData();
  enableSync(false);
  resetDirectorClient();
  resetDirectorAvailabilityCache();
});

afterEach(() => {
  resetDirectorClient();
  resetDirectorAvailabilityCache();
});

describe('getDirectorAvailability', () => {
  it('同步关闭 → rules（不发请求）', async () => {
    const client = stub();
    configureDirectorClient(client);
    await expect(getDirectorAvailability()).resolves.toEqual({ source: 'rules', reason: 'disabled' });
    expect(client.health).not.toHaveBeenCalled();
  });

  it('同步开启 + configured=false → rules / not_configured', async () => {
    enableSync();
    configureDirectorClient(stub({ health: vi.fn(async () => health({ configured: false })) }));
    await expect(getDirectorAvailability()).resolves.toEqual({
      source: 'rules',
      reason: 'not_configured',
    });
  });

  it('synthetic=true → ai_test；真实供应商 → ai 并带模型与提示词版本', async () => {
    enableSync();
    configureDirectorClient(stub({ health: vi.fn(async () => health({ synthetic: true })) }));
    await expect(getDirectorAvailability()).resolves.toMatchObject({ source: 'ai_test' });

    resetDirectorAvailabilityCache();
    configureDirectorClient(stub());
    await expect(getDirectorAvailability()).resolves.toEqual({
      source: 'ai',
      model: 'gpt-x',
      promptVersion: '1.0.0',
      synthetic: false,
    });
  });

  it('60 秒内复用缓存；force 重新询问', async () => {
    enableSync();
    const client = stub();
    configureDirectorClient(client);
    await getDirectorAvailability({ now: 1_000 });
    await getDirectorAvailability({ now: 1_000 + 59_000 });
    expect(client.health).toHaveBeenCalledTimes(1);
    await getDirectorAvailability({ now: 1_000 + 61_000 });
    expect(client.health).toHaveBeenCalledTimes(2);
    await getDirectorAvailability({ force: true, now: 1_000 + 62_000 });
    expect(client.health).toHaveBeenCalledTimes(3);
  });

  it('健康检查抛错 → rules / unreachable，绝不默认 AI', async () => {
    enableSync();
    configureDirectorClient(
      stub({ health: vi.fn(async () => { throw Object.assign(new Error('down'), { code: 'api_unreachable' }); }) }),
    );
    await expect(getDirectorAvailability()).resolves.toEqual({ source: 'rules', reason: 'unreachable' });
  });
});

describe('createVideoWithDirector', () => {
  it("availability='rules' → 本地规则草案，不调用客户端", async () => {
    const client = stub();
    configureDirectorClient(client);
    const result = await createVideoWithDirector({ ...CREATE_INPUT(), availability: 'rules' });
    expect(result.source).toBe('rules');
    expect(result.videoId).toBeTruthy();
    expect(client.createPlan).not.toHaveBeenCalled();
    expect(useStudioStore.getState().videos[0]!.id).toBe(result.videoId);
  });

  it("AI 成功 → 服务端编译的视频入库，助手消息带 ai 来源徽标", async () => {
    enableSync(true, 7);
    const client = stub();
    configureDirectorClient(client);
    const result = await createVideoWithDirector({ ...CREATE_INPUT(), availability: 'ai' });

    expect(result.source).toBe('ai');
    expect(result.videoId).toBe('vid_ai_compiled');
    const stored = useStudioStore.getState().videos.find((video) => video.id === 'vid_ai_compiled')!;
    expect(stored).toBeDefined();
    expect(stored.directorMessages.at(-1)!.generation).toEqual({
      id: 'dgen_plan0001',
      source: 'ai',
      model: 'gpt-x',
      promptVersion: '1.0.0',
    });
    expect(directorSourceLabel(stored.directorMessages.at(-1)!)).toBe(
      '真实 AI · gpt-x · prompt 1.0.0',
    );

    const [, request, key] = (client.createPlan as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(request.baseRevision).toBe(7);
    expect(key).toMatch(/^dir-plan-/);
  });

  it("synthetic 供应商 → ai_test 徽标为「测试模型（非真实 AI）」", async () => {
    enableSync();
    configureDirectorClient(
      stub({
        createPlan: vi.fn(async () =>
          planResponse({
            generation: { ...planResponse().generation, synthetic: true, provider: 'deterministic_test' },
          }),
        ),
      }),
    );
    const result = await createVideoWithDirector({ ...CREATE_INPUT(), availability: 'ai_test' });
    expect(result.source).toBe('ai_test');
    const message = useStudioStore
      .getState()
      .videos.find((video) => video.id === 'vid_ai_compiled')!
      .directorMessages.at(-1)!;
    expect(directorSourceLabel(message)).toBe('测试模型（非真实 AI）');
  });

  it('fallback_required（无 video）→ 规则草案 + rules_fallback 与原因', async () => {
    enableSync();
    configureDirectorClient(
      stub({
        createPlan: vi.fn(async () =>
          planResponse({
            generation: {
              ...planResponse().generation,
              outcome: 'fallback_required',
              fallbackReason: 'policy_violation',
            },
            video: undefined,
          }),
        ),
      }),
    );
    const before = useStudioStore.getState().videos.length;
    const result = await createVideoWithDirector({ ...CREATE_INPUT(), availability: 'ai' });
    expect(result.source).toBe('rules_fallback');
    expect(result.fallbackReason).toBe('policy_violation');
    expect(useStudioStore.getState().videos.length).toBe(before + 1);
    expect(result.videoId).not.toBe('vid_ai_compiled');
  });

  it('网络错误 → 规则草案 + rules_fallback，错误信息透传', async () => {
    enableSync();
    configureDirectorClient(
      stub({ createPlan: vi.fn(async () => { throw new Error('请求超时'); }) }),
    );
    const result = await createVideoWithDirector({ ...CREATE_INPUT(), availability: 'ai' });
    expect(result.source).toBe('rules_fallback');
    expect(result.fallbackReason).toBe('请求超时');
  });

  it('工作区推送冲突 → 规则草案，不拿陈旧事实策划', async () => {
    useWorkspaceSyncStore.setState({
      config: { enabled: true, baseUrl: '/api', workspaceId: WORKSPACE_ID },
      phase: 'conflict',
      remoteRevision: 3,
    });
    const client = stub();
    configureDirectorClient(client);
    const result = await createVideoWithDirector({ ...CREATE_INPUT(), availability: 'ai' });
    expect(result.source).toBe('rules_fallback');
    expect(result.fallbackReason).toContain('规则草案');
    expect(client.createPlan).not.toHaveBeenCalled();
  });
});

describe('sendDirectorCommandRemote', () => {
  function commandResponse(): DirectorCommandResponseV1 {
    return {
      generation: {
        ...planResponse().generation,
        id: 'dgen_cmd0001',
        kind: 'command',
        promptId: 'director.command',
      },
      result: {
        intent: 'edit',
        reply: '已把开场改得更短。',
        changes: [{ field: 'narration', label: '缩短开场' }],
        video: { ...compiledVideo(), scriptVersion: 2 },
      },
    };
  }

  it("availability='rules' → null（交由本地解释器）", async () => {
    const client = stub();
    configureDirectorClient(client);
    await expect(
      sendDirectorCommandRemote({ videoId: 'whatever', command: '改短', availability: 'rules' }),
    ).resolves.toBeNull();
    expect(client.sendCommand).not.toHaveBeenCalled();
  });

  it('远端成功 → DirectorResult 且追加来源徽标', async () => {
    enableSync(true, 4);
    const state = useStudioStore.getState();
    const videoId = state.videos[0]!.id;
    configureDirectorClient(stub({ sendCommand: vi.fn(async () => commandResponse()) }));

    const result = await sendDirectorCommandRemote({ videoId, command: '改短', availability: 'ai' });
    expect(result?.intent).toBe('edit');
    expect(result?.recognized).toBe(true);
    expect(result?.changes).toHaveLength(1);
    expect(result?.video.directorMessages.at(-1)!.generation?.source).toBe('ai');
  });

  it('只有 generation、没有 result（回答问题）→ null，并把回复写进消息', async () => {
    enableSync();
    const videoId = useStudioStore.getState().videos[0]!.id;
    configureDirectorClient(
      stub({
        sendCommand: vi.fn(async () => ({
          generation: { ...planResponse().generation, id: 'dgen_q1', kind: 'command' as const },
        })),
      }),
    );
    const before = useStudioStore.getState().videos[0]!.directorMessages.length;
    await expect(
      sendDirectorCommandRemote({ videoId, command: '为什么？', availability: 'ai' }),
    ).resolves.toBeNull();
    const messages = useStudioStore.getState().videos.find((video) => video.id === videoId)!
      .directorMessages;
    expect(messages.length).toBe(before + 1);
    expect(messages.at(-1)!.generation?.id).toBe('dgen_q1');
  });
});

describe('sendDirectorCommand（store 集成）', () => {
  it('同步开启且远程失败 → 本地解释器仍作答，消息没有 AI 徽标', async () => {
    enableSync();
    const videoId = useStudioStore.getState().videos[0]!.id;
    configureDirectorClient(stub({ sendCommand: vi.fn(async () => { throw new Error('down'); }) }));
    const result = await useStudioStore.getState().sendDirectorCommand(videoId, '把开场缩短');
    // The local rules interpreter answers regardless; what matters is that it
    // is not labelled AI.
    expect(result).not.toBeNull();
    const messages = useStudioStore.getState().videos.find((video) => video.id === videoId)!
      .directorMessages;
    expect(messages.at(-1)!.generation).toBeUndefined();
  }, 20_000);

  it('同步关闭 → 不发任何请求', async () => {
    const client = stub();
    configureDirectorClient(client);
    const videoId = useStudioStore.getState().videos[0]!.id;
    await useStudioStore.getState().sendDirectorCommand(videoId, '把开场缩短');
    expect(client.sendCommand).not.toHaveBeenCalled();
    expect(client.health).not.toHaveBeenCalled();
  }, 20_000);
});
