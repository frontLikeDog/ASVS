// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { StudioSnapshot } from '@asvs/domain';
import { buildApp } from '../app';
import type { BuiltApp } from '../app';
import { ScriptedModel } from '../director/testing/scripted-model';
import { asset, brief, claim, feature, project } from '../director/testing/fixtures';
import type { DirectorRuntimeConfig } from '../director/types';

/**
 * docs/17 §9 — the HTTP contract of the director routes.
 *
 * What matters here is the trust boundary, not the state machine (which
 * `director-service.test.ts` owns): a client cannot supply facts, cannot skip
 * idempotency, cannot quietly write over a revision it did not read, and an
 * unconfigured deployment says so instead of pretending.
 */

const WS = 'ws_director_routes';

function runtimeConfig(overrides: Partial<DirectorRuntimeConfig> = {}): DirectorRuntimeConfig {
  return {
    model: {
      provider: 'deterministic_test',
      model: 'scripted-v1',
      apiKey: undefined,
      baseUrl: undefined,
      jsonMode: 'json_schema',
      timeoutMs: 1_000,
      maxRetries: 0,
      temperature: 0,
      maxOutputTokens: 2_000,
      inputPriceMicroUsdPerMillion: undefined,
      outputPriceMicroUsdPerMillion: undefined,
    },
    maxRepairs: 2,
    maxConcurrent: 2,
    maxCostUsdPerRequest: 0.5,
    dailyBudgetUsd: 5,
    ...overrides,
  } as DirectorRuntimeConfig;
}

let built: BuiltApp | null = null;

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

async function makeApp(options: { model?: ScriptedModel | null; config?: DirectorRuntimeConfig } = {}): Promise<FastifyInstance> {
  built = await buildApp({
    dbPath: ':memory:',
    logger: false,
    speechService: null,
    captureExecutor: null,
    qaRunner: null,
    directorModel: options.model === undefined ? new ScriptedModel() : options.model,
    directorConfig: options.config ?? runtimeConfig(),
  });
  const put = await built.app.inject({
    method: 'PUT',
    url: `/v1/workspaces/${WS}`,
    payload: { schemaVersion: 2, baseRevision: 0, workspace: snapshot() },
  });
  if (put.statusCode !== 200) throw new Error(`workspace PUT failed: ${put.statusCode} ${put.body}`);
  return built.app;
}

/** Revision the server currently holds (the plan route requires an exact match). */
async function currentRevision(app: FastifyInstance): Promise<number> {
  const response = await app.inject({ method: 'GET', url: `/v1/workspaces/${WS}` });
  return (response.json() as { revision: number }).revision;
}

function planBody(overrides: Record<string, unknown> = {}) {
  return {
    projectId: 'proj_dir',
    videoTitle: 'AI 策划',
    mode: 'release_video',
    brief: brief(),
    baseRevision: 1,
    ...overrides,
  };
}

function key(suffix = 'a'): Record<string, string> {
  return { 'idempotency-key': `idem-route-${suffix}-0001` };
}

afterEach(async () => {
  if (built) await built.app.close();
  built = null;
});

describe('POST /director/plans · 信任边界', () => {
  it('请求体携带 claims 被 400 拒绝（事实只能来自服务端）', async () => {
    const app = await makeApp();
    const response = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/director/plans`,
      headers: key('claims'),
      payload: planBody({ claims: [{ id: 'claim_forged', statement: '已上线' }] }),
    });
    expect(response.statusCode).toBe(400);
    const body = response.json() as { error: { code: string; details: unknown } };
    expect(body.error.code).toBe('invalid_request');
    expect(JSON.stringify(body.error.details)).toContain('claims');
  });

  it.each(['features', 'evidence', 'assets'])('请求体携带 %s 被 400 拒绝', async (field) => {
    const app = await makeApp();
    const response = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/director/plans`,
      headers: key(field),
      payload: planBody({ [field]: [] }),
    });
    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: { code: string } }).error.code).toBe('invalid_request');
  });

  it('缺少 Idempotency-Key 返回 400 且不调用模型', async () => {
    const model = new ScriptedModel();
    const app = await makeApp({ model });
    const response = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/director/plans`,
      payload: planBody(),
    });
    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: { code: string } }).error.code).toBe('invalid_request');
    expect(model.callCount).toBe(0);
  });

  it('idempotency key 过短返回 400', async () => {
    const app = await makeApp();
    const response = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/director/plans`,
      headers: { 'idempotency-key': 'short' },
      payload: planBody(),
    });
    expect(response.statusCode).toBe(400);
  });

  it('非法 workspaceId 返回 400', async () => {
    const app = await makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/not%20valid!/director/plans',
      headers: key('ws'),
      payload: planBody(),
    });
    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: { code: string } }).error.code).toBe('invalid_workspace_id');
  });

  it('baseRevision 落后返回 409 且带当前 revision', async () => {
    const app = await makeApp();
    const current = await currentRevision(app);
    const stale = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/director/plans`,
      headers: key('conflict'),
      payload: planBody({ baseRevision: current - 1 }),
    });
    expect(stale.statusCode).toBe(409);
    const body = stale.json() as { error: { code: string; details?: { currentRevision?: number } } };
    expect(body.error.code).toBe('workspace_revision_mismatch');
    expect(body.error.details?.currentRevision).toBe(current);
  });

  it('同一 Idempotency-Key 重放返回逐字节相同的响应且不重复计费', async () => {
    const model = new ScriptedModel();
    const app = await makeApp({ model });
    const send = () =>
      app.inject({
        method: 'POST',
        url: `/v1/workspaces/${WS}/director/plans`,
        headers: key('replay'),
        payload: planBody(),
      });
    const first = await send();
    const callsAfterFirst = model.callCount;
    const second = await send();
    expect(first.statusCode).toBe(200);
    expect(second.body).toBe(first.body);
    expect(model.callCount).toBe(callsAfterFirst);
    const body = first.json() as { generation: { outcome: string }; video: { id: string } };
    expect(body.generation.outcome).toBe('generated');
    expect(body.video.id).toMatch(/^vid_/);
  });

  it('成功响应带可审计的来源标记与策略版本', async () => {
    const app = await makeApp();
    const response = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/director/plans`,
      headers: key('source'),
      payload: planBody(),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      generation: { outcome: string; synthetic: boolean; policyVersion: string; provider: string; promptId: string };
    };
    expect(body.generation.outcome).toBe('generated');
    // `synthetic: true` is exactly what the UI turns into the 「测试模型」 badge.
    expect(body.generation.synthetic).toBe(true);
    expect(body.generation.policyVersion).toBe('director-v1');
    expect(body.generation.provider).toBe('scripted_model');
    expect(body.generation.promptId).toBe('director.plan');
  });

  it('未配置模型时 503 director_not_configured，且规则草案绝不标成 AI 生成', async () => {
    const app = await makeApp({ model: null });
    const response = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/director/plans`,
      headers: key('unconfigured'),
      payload: planBody(),
    });
    expect(response.statusCode).toBe(503);
    const body = response.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('director_not_configured');
    expect(response.body).not.toContain('"source":"ai"');
  });

  it('health 报告未配置且绝不回传 key', async () => {
    const app = await makeApp({ model: null });
    const response = await app.inject({ method: 'GET', url: '/v1/health' });
    const body = response.json() as {
      director: { configured: boolean; budget: unknown; promptVersions: Record<string, string> };
    };
    expect(body.director.configured).toBe(false);
    expect(Object.keys(body.director.promptVersions).sort()).toEqual([
      'director.command',
      'director.plan',
      'director.repair',
    ]);
    expect(response.body.toLowerCase()).not.toContain('apikey');
    expect(response.body).not.toMatch(/sk-[A-Za-z0-9]/);
  });

  it('并发超过 maxConcurrent 时 429 director_busy', async () => {
    const slow = new ScriptedModel({ config: {} });
    const original = slow.generate.bind(slow);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    slow.generate = async (request) => {
      await gate;
      return original(request);
    };
    const app = await makeApp({ model: slow, config: runtimeConfig({ maxConcurrent: 1 }) });

    const first = app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/director/plans`,
      headers: key('busy-1'),
      payload: planBody(),
    });
    // Give the first request time to enter the gate.
    await new Promise((resolve) => setTimeout(resolve, 25));
    const second = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/director/plans`,
      headers: key('busy-2'),
      payload: planBody(),
    });
    release();
    expect(second.statusCode).toBe(429);
    expect((second.json() as { error: { code: string } }).error.code).toBe('director_busy');
    expect((await first).statusCode).toBe(200);
  });
});

describe('director routes · 未知工作区与命令', () => {
  it('未知工作区返回 404 而不是凭空造视频', async () => {
    const app = await makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/ws_missing/director/plans',
      headers: key('missing'),
      payload: planBody(),
    });
    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: { code: string } }).error.code).toBe('workspace_not_found');
  });

  it('命令路由返回 reply 且不修改 question 类指令的工程', async () => {
    const app = await makeApp();
    const plan = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/director/plans`,
      headers: key('cmd-plan'),
      payload: planBody(),
    });
    expect(plan.statusCode).toBe(200);
    const planned = plan.json() as {
      video: { id: string; scenes: Array<{ id: string }> };
      generation: { workspaceRevision: number };
    };
    // The plan route never writes the workspace: the client owns the PUT that
    // persists the returned video (so revisioning stays in one place).
    const put = await app.inject({
      method: 'PUT',
      url: `/v1/workspaces/${WS}`,
      payload: {
        schemaVersion: 2,
        baseRevision: await currentRevision(app),
        workspace: snapshot({ videos: [planned.video as never] }),
      },
    });
    expect(put.statusCode).toBe(200);

    const command = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/director/commands`,
      headers: key('cmd-question'),
      payload: {
        baseRevision: await currentRevision(app),
        videoId: planned.video.id,
        command: '现在的开头够吸引人吗？',
      },
    });
    expect(command.statusCode).toBe(200);
    const body = command.json() as {
      generation: { promptId: string; outcome: string };
      result: { intent: string; reply: string; changes: unknown[]; video: { scenes: Array<{ id: string }> } };
    };
    expect(body.generation.promptId).toBe('director.command');
    expect(body.generation.outcome).toBe('generated');
    expect(body.result.intent).toBe('question');
    expect(body.result.reply.length).toBeGreaterThan(0);
    expect(body.result.changes).toEqual([]);
    expect(body.result.video.scenes.map((scene) => scene.id)).toEqual(
      planned.video.scenes.map((scene) => scene.id),
    );
  });

  it('命令路由拒绝请求体里的 video 覆盖', async () => {
    const app = await makeApp();
    const response = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/director/commands`,
      headers: key('cmd-extra'),
      payload: { baseRevision: 1, videoId: 'vid_x', command: '改一下', video: {} },
    });
    expect(response.statusCode).toBe(400);
  });
});

describe('GET /director/generations', () => {
  it('缺 videoId 返回 400', async () => {
    const app = await makeApp();
    const response = await app.inject({ method: 'GET', url: `/v1/workspaces/${WS}/director/generations` });
    expect(response.statusCode).toBe(400);
  });

  it('返回该视频的审计摘要，不含提示词全文', async () => {
    const app = await makeApp();
    const planned = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WS}/director/plans`,
      headers: key('gen-list'),
      payload: planBody(),
    });
    const videoId = (planned.json() as { video: { id: string } }).video.id;
    const listed = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/${WS}/director/generations?videoId=${encodeURIComponent(videoId)}`,
    });
    expect(listed.statusCode).toBe(200);
    const body = listed.json() as { generations: Array<{ id: string; outcome: string; promptId: string }> };
    expect(body.generations.length).toBeGreaterThan(0);
    expect(body.generations[0]!.promptId).toBe('director.plan');
    expect(listed.body).not.toContain('You are a video director');
    expect(listed.body).not.toContain('Canary');
  });
});
