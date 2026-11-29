import { describe, expect, it, vi } from 'vitest';
import type { VideoProject } from '@asvs/domain';
import type { DirectorGenerationSummaryV1, DirectorHealthV1 } from '@asvs/domain/director';
import {
  DirectorHttpError,
  HttpDirectorClient,
} from './http-director-client';

/**
 * docs/17 §11.1 — the browser's director boundary.
 *
 * The client is the last place a bad server response can be stopped before it
 * becomes a workspace write, so these tests are about *refusal*: an unknown
 * shape, a truncated reply, an unconfigured deployment and a timeout must all
 * surface as a typed error the caller can branch on — never as a plausible
 * `undefined` that the wizard would treat as "no video, carry on".
 */

const ISO = '2026-11-29T10:00:00.000Z';
const WORKSPACE_ID = 'ws_demo';

function generation(overrides: Partial<DirectorGenerationSummaryV1> = {}): DirectorGenerationSummaryV1 {
  return {
    id: 'dgen_abcdef123456',
    kind: 'plan',
    outcome: 'generated',
    provider: 'deterministic_test',
    model: 'scripted-v1',
    synthetic: true,
    promptId: 'director.plan',
    promptVersion: '1.0.0',
    policyVersion: 'director-v1',
    attempts: 1,
    repairCount: 0,
    inputTokens: 120,
    outputTokens: 80,
    costStatus: 'not_billed',
    latencyMs: 12,
    findings: [],
    openQuestions: [],
    createdAt: ISO,
    ...overrides,
  };
}

function video(): VideoProject {
  return {
    id: 'vid_ai_1',
    projectId: 'proj_dir',
    title: 'AI 视频',
    mode: 'release_video',
    stage: 'script_review',
    fps: 30,
    brief: {
      objective: '介绍更新',
      audience: '团队',
      featureIds: ['feat_knowledge'],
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
        id: 'scene_1',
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

function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function makeClient(fetchImpl: ReturnType<typeof vi.fn>) {
  return new HttpDirectorClient({
    baseUrl: '/api/',
    fetchImpl: fetchImpl as unknown as typeof fetch,
    timeoutMs: 0,
  });
}

describe('HttpDirectorClient', () => {
  it('health 读取 /v1/health 的 director 块，并规范化 baseUrl 尾斜杠', async () => {
    const health: DirectorHealthV1 = {
      configured: true,
      provider: 'openai_compatible',
      model: 'gpt-x',
      synthetic: false,
      jsonMode: 'json_schema',
      promptVersions: { 'director.plan': '1.0.0' },
      policyVersion: 'director-v1',
      budget: { perRequestUsd: 0.5, dailyUsd: 5, budgetEnforced: true },
    };
    const fetchImpl = vi.fn(async () => response({ ok: true, director: health }));
    const client = makeClient(fetchImpl);

    expect(await client.health()).toEqual(health);
    expect(fetchImpl).toHaveBeenCalledWith('/api/v1/health', expect.anything());
  });

  it('health 缺 director 块 → 503 director_not_configured（老服务器不等于已配置）', async () => {
    const client = makeClient(vi.fn(async () => response({ ok: true, tts: {} })));
    const error = await client.health().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DirectorHttpError);
    expect((error as DirectorHttpError).code).toBe('director_not_configured');
    expect((error as DirectorHttpError).notConfigured).toBe(true);
  });

  it('createPlan 发送 Idempotency-Key 并按 DirectorPlanResponseV1 校验', async () => {
    const fetchImpl = vi.fn(async () =>
      response({ generation: generation(), video: video() }),
    );
    const client = makeClient(fetchImpl);
    const body = await client.createPlan(
      WORKSPACE_ID,
      {
        projectId: 'proj_dir',
        videoTitle: 'AI 视频',
        mode: 'release_video',
        brief: video().brief,
        baseRevision: 3,
      },
      'idem-plan-0001',
    );

    expect(body.video?.id).toBe('vid_ai_1');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`/api/v1/workspaces/${WORKSPACE_ID}/director/plans`);
    expect((init.headers as Record<string, string>)['idempotency-key']).toBe('idem-plan-0001');
    expect(JSON.parse(String(init.body))).toMatchObject({ baseRevision: 3, videoTitle: 'AI 视频' });
  });

  it('不合法的 video 被拒绝：一个镜头都没有的视频不能写进工作区', async () => {
    // `videoProjectSchema` is not strict (persisted history predates several
    // fields), so the client's guarantee is narrower and worth pinning: a
    // response whose *required* shape is wrong never reaches the store.
    const broken = { ...video(), scenes: undefined };
    const client = makeClient(vi.fn(async () => response({ generation: generation(), video: broken })));
    await expect(
      client.createPlan(
        WORKSPACE_ID,
        {
          projectId: 'proj_dir',
          videoTitle: 'AI 视频',
          mode: 'release_video',
          brief: video().brief,
          baseRevision: 3,
        },
        'idem-plan-0002',
      ),
    ).rejects.toBeInstanceOf(Error);
  });

  it('响应缺 generation → 拒绝（没有审计摘要就没有可展示的来源徽标）', async () => {
    const client = makeClient(vi.fn(async () => response({ video: video() })));
    await expect(
      client.createPlan(
        WORKSPACE_ID,
        {
          projectId: 'proj_dir',
          videoTitle: 'AI 视频',
          mode: 'release_video',
          brief: video().brief,
          baseRevision: 3,
        },
        'idem-plan-0003',
      ),
    ).rejects.toBeInstanceOf(Error);
  });

  it('senCommand 结果可选：question 不含 result 时解析成功且 result 为 undefined', async () => {
    const client = makeClient(vi.fn(async () => response({ generation: generation({ kind: 'command' }) })));
    const body = await client.sendCommand(
      WORKSPACE_ID,
      { videoId: 'vid_ai_1', command: '为什么这样写？', baseRevision: 4 },
      'idem-cmd-0001',
    );
    expect(body.result).toBeUndefined();
    expect(body.generation.kind).toBe('command');
  });

  it('错误体映射为 DirectorHttpError，并保留 status / code / details', async () => {
    const client = makeClient(
      vi.fn(async () =>
        response(
          {
            error: {
              code: 'workspace_revision_mismatch',
              message: '工作区已更新',
              details: { currentRevision: 9 },
            },
          },
          409,
        ),
      ),
    );
    const error = (await client
      .sendCommand(WORKSPACE_ID, { videoId: 'vid_ai_1', command: '改一下', baseRevision: 4 }, 'idem-0003')
      .catch((caught: unknown) => caught)) as DirectorHttpError;

    expect(error.status).toBe(409);
    expect(error.code).toBe('workspace_revision_mismatch');
    expect(error.staleRevision).toBe(true);
    expect(error.details).toEqual({ currentRevision: 9 });
  });

  it('非 JSON 错误体也能给出可读错误码', async () => {
    const client = makeClient(
      vi.fn(
        async () =>
          ({ ok: false, status: 502, json: async () => { throw new Error('html'); } }) as unknown as Response,
      ),
    );
    const error = (await client
      .listGenerations(WORKSPACE_ID, 'vid_ai_1')
      .catch((caught: unknown) => caught)) as DirectorHttpError;
    expect(error.code).toBe('http_502');
  });

  it('listGenerations 携带 videoId 查询参数', async () => {
    const fetchImpl = vi.fn(async () => response({ generations: [generation()] }));
    const client = makeClient(fetchImpl);
    const list = await client.listGenerations(WORKSPACE_ID, 'vid_ai_1');
    expect(list).toHaveLength(1);
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(url).toBe(`/api/v1/workspaces/${WORKSPACE_ID}/director/generations?videoId=vid_ai_1`);
  });

  it('网络失败 → api_unreachable；超时 → request_timeout', async () => {
    const unreachable = makeClient(vi.fn(async () => { throw new TypeError('failed to fetch'); }));
    const a = (await unreachable.health().catch((caught: unknown) => caught)) as DirectorHttpError;
    expect(a.code).toBe('api_unreachable');
    expect(a.status).toBe(0);

    const timeout = makeClient(
      vi.fn(async () => { throw new DOMException('aborted', 'TimeoutError'); }),
    );
    const b = (await timeout.health().catch((caught: unknown) => caught)) as DirectorHttpError;
    expect(b.code).toBe('request_timeout');
  });
});
