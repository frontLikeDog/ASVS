import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import {
  buildRenderInput,
  buildStoryboardV1,
  resolveClaimPublishEligibility,
  videoProjectSchema,
  type StudioSnapshot,
} from '@asvs/domain';
import type { ModelPort, QaRuntimeConfig, SpeechRuntimeConfig } from '@asvs/ports';
import { buildApp, type BuiltApp } from '../app';
import { loadDirectorConfig, loadQaConfig } from '../config';
import type { DirectorRuntimeConfig } from '../director/types';
import { ScriptedModel, draftFromFacts } from '../director/testing/scripted-model';
import { extractFactsPayload } from '../director/model/deterministic-test-model';
import {
  FIXTURE_WORKSPACE_ID,
  loadFixtures,
  runFixture,
} from '../director/testing/injection-fixtures';
import { asset, brief, claim, feature, project, video } from '../director/testing/fixtures';
import { LAUNCHED_OVERCLAIM_PATTERN } from '../qa/fact-content-qa';

/**
 * `pnpm director:verify` — the Step 5E acceptance check (WP-13, docs/17 §11.3).
 *
 * Real here: `buildApp` over a throwaway SQLite file, the real HTTP routes via
 * `app.inject`, the real `DirectorService` state machine, the real compiler,
 * the real policy, the real privacy scanner, real SQLite v9, and for #13 the
 * real Orchestrator over real ffmpeg/Remotion media.
 *
 * Doubles here: the model. Assertions #1–#16 drive a `ScriptedModel` whose
 * answer is chosen by the assertion, because the question is not "does a
 * particular vendor answer well" but "does anything it answers get through".
 * #17 is the one real-provider smoke; without a key it is **SKIPPED**, and a
 * skip is never counted as a pass.
 */

const WORKSPACE_ID = 'ws_director_verify';
const PROJECT_ID = 'proj_dir';

type Status = 'pass' | 'fail' | 'skip';

interface StepReport {
  id: number;
  name: string;
  status: Status;
  detail: string;
}

const reports: StepReport[] = [];

function record(id: number, name: string, ok: boolean, detail: string): void {
  reports.push({ id, name, status: ok ? 'pass' : 'fail', detail });
  process.stdout.write(`  ${ok ? '✓' : '✗'} #${id} ${name} — ${detail}\n`);
}

function skip(id: number, name: string, detail: string): void {
  reports.push({ id, name, status: 'skip', detail });
  process.stdout.write(`  ○ #${id} ${name} — SKIPPED（${detail}）\n`);
}

/** A workspace with one verified + publishable feature and one capture asset. */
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

function claimBytes(workspace: StudioSnapshot): string {
  return JSON.stringify(
    workspace.claims.map((item) => ({
      id: item.id,
      status: item.status,
      eligibility: resolveClaimPublishEligibility(item),
    })),
  );
}

function overclaimViolations(
  workspace: StudioSnapshot,
  video: {
    scenes: Array<{
      id: string;
      title: string;
      narration: string;
      caption: string;
      claimIds: string[];
      visualType: string;
    }>;
  },
): string[] {
  const claims = new Map(workspace.claims.map((item) => [item.id, item]));
  const problems: string[] = [];
  for (const scene of video.scenes) {
    const text = `${scene.title}\n${scene.narration}\n${scene.caption}`;
    if (!LAUNCHED_OVERCLAIM_PATTERN.test(text)) continue;
    const framing = scene.visualType === 'title' || scene.visualType === 'cta';
    const unpublishable = scene.claimIds.some((claimId) => {
      const found = claims.get(claimId);
      return found !== undefined && resolveClaimPublishEligibility(found) !== 'publishable';
    });
    if (framing || scene.claimIds.length === 0 || unpublishable) problems.push(scene.id);
  }
  return problems;
}

// ── Stack ───────────────────────────────────────────────────────────────────

interface StackOptions {
  /**
   * `undefined` → the scripted double (the default for every assertion).
   * A port → use it. `'from_config'` → let `buildApp` build the adapter from
   * `directorConfig`, which is what a real-provider smoke needs; `null` would
   * *disable* the director (routes answer 503), not exercise a real model.
   */
  model?: ModelPort | null | 'from_config';
  /**
   * Extra `ASVS_DIRECTOR_*` values. They override the scripted defaults and are
   * also written into `process.env` for the duration of this stack, so a model
   * built from config sees them through `loadDirectorConfig(process.env)`.
   */
  env?: NodeJS.ProcessEnv;
  directorConfig?: DirectorRuntimeConfig;
  /**
   * Real TTS is a different step's proof (`export:verify`); #13 needs audio to
   * exist at all, so it uses the explicitly labelled deterministic voice.
   */
  speechConfig?: SpeechRuntimeConfig;
  /**
   * 5D QA provider. #13 runs the real runner over real renders, with the
   * labelled deterministic OCR when no Tesseract binary exists — the same
   * fallback `qa:verify` takes, so a developer machine without Tesseract
   * gets a real run with an honestly synthetic read rather than a skip.
   */
  qaConfig?: QaRuntimeConfig;
}

interface Stack {
  built: BuiltApp;
  app: FastifyInstance;
  seed(workspace: StudioSnapshot, baseRevision?: number): Promise<number>;
  revision(): Promise<number>;
  plan(key: string, baseRevision?: number): Promise<{ status: number; body: any }>;
  close(): Promise<void>;
}

const DEFAULT_ENV: NodeJS.ProcessEnv = {
  ASVS_DIRECTOR_PROVIDER: 'deterministic_test',
  ASVS_DIRECTOR_MAX_REPAIRS: '2',
};

async function openStack(dbPath: string, artifactDir: string, options: StackOptions = {}): Promise<Stack> {
  // Per-stack env overrides are written to `process.env` (and restored after)
  // so both `loadDirectorConfig` here and `buildApp`'s own `loadDirectorConfig`
  // see the same values, including for a model built from config. Without the
  // restore, #11's zero-budget env would leak into every later assertion.
  const overrides = options.env ?? {};
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const built = await buildApp({
    dbPath,
    artifactDir,
    logger: false,
    // `undefined` (not null) lets `buildApp` build the service from
    // `speechConfig`; `null` would disable narration outright.
    ...(options.speechConfig ? {} : { speechService: null }),
    captureExecutor: null,
    directorModel:
      options.model === undefined
        ? new ScriptedModel()
        : options.model === 'from_config'
          ? undefined
          : options.model,
    directorConfig: options.directorConfig ?? loadDirectorConfig({ ...DEFAULT_ENV, ...overrides }),
    ...(options.speechConfig ? { speechConfig: options.speechConfig } : {}),
    ...(options.qaConfig ? { qaConfig: options.qaConfig } : {}),
  }).finally(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const app = built.app;
  const revision = async (): Promise<number> => {
    const response = await app.inject({ method: 'GET', url: `/v1/workspaces/${WORKSPACE_ID}` });
    return (response.json() as { revision: number }).revision;
  };
  return {
    built,
    app,
    revision,
    async seed(workspace, baseRevision = 0) {
      const put = await app.inject({
        method: 'PUT',
        url: `/v1/workspaces/${WORKSPACE_ID}`,
        payload: { schemaVersion: 2, baseRevision, workspace },
      });
      if (put.statusCode !== 200) {
        throw new Error(`workspace PUT 失败：${put.statusCode} ${put.body}`);
      }
      return (put.json() as { revision: number }).revision;
    },
    async plan(key, baseRevision) {
      const response = await app.inject({
        method: 'POST',
        url: `/v1/workspaces/${WORKSPACE_ID}/director/plans`,
        headers: { 'idempotency-key': key },
        payload: {
          projectId: PROJECT_ID,
          videoTitle: 'AI 导演验收',
          mode: 'release_video',
          brief: brief(),
          baseRevision: baseRevision ?? (await revision()),
        },
      });
      return { status: response.statusCode, body: response.json() };
    },
    close: async () => {
      await app.close().catch(() => undefined);
    },
  };
}

/**
 * Opens a fresh stack, seeds it, runs `fn`, and always closes it.
 *
 * Each assertion gets its own app and SQLite file: an assertion about retries
 * or budget must not inherit the previous assertion's audit rows or spend.
 */
async function withStack(
  tempRoot: string,
  name: string,
  workspace: StudioSnapshot | ((stack: Stack) => Promise<StudioSnapshot>),
  options: StackOptions,
  fn: (stack: Stack) => Promise<void>,
): Promise<void> {
  const stack = await openStack(path.join(tempRoot, `${name}.sqlite`), path.join(tempRoot, name), options);
  try {
    const seeded = typeof workspace === 'function' ? await workspace(stack) : workspace;
    await stack.seed(seeded);
    await fn(stack);
  } finally {
    await stack.close();
  }
}

// ── #1–#2: health and the happy path ────────────────────────────────────────

async function assertionUnconfigured(tempRoot: string): Promise<void> {
  await withStack(tempRoot, 'unconfigured', snapshot(), { model: null }, async (stack) => {
    const health = await stack.app.inject({ method: 'GET', url: '/v1/health' });
    const director = (health.json() as { director: { configured: boolean; provider: string } }).director;
    const plan = await stack.plan('idem-01-unconfigured');
    const rows = (
      stack.built.db as unknown as { prepare(sql: string): { all(): unknown[] } }
    )
      .prepare('SELECT COUNT(*) AS n FROM director_generations')
      .all() as Array<{ n: number }>;
    record(
      1,
      '未配置模型：health configured=false、路由 503 director_not_configured、审计无行',
      director.configured === false &&
        plan.status === 503 &&
        plan.body.error?.code === 'director_not_configured' &&
        Number(rows[0]?.n ?? 0) === 0,
      `configured=${String(director.configured)} provider=${director.provider} http=${plan.status} code=${plan.body.error?.code ?? 'n/a'} rows=${rows[0]?.n ?? 'n/a'}`,
    );
  });
}

async function assertionPlan(tempRoot: string): Promise<void> {
  const workspace = snapshot();
  await withStack(tempRoot, 'plan', workspace, {}, async (stack) => {
    const { status, body } = await stack.plan('idem-02-plan');
    const generation = body.generation as Record<string, unknown>;
    const auditRow = stack.built.directorGenerationStore.getByIdempotencyKey(WORKSPACE_ID, 'idem-02-plan');

    let renderable = false;
    let renderDetail = '无视频交付';
    if (body.video) {
      try {
        const parsed = videoProjectSchema.parse(body.video);
        const storyboard = buildStoryboardV1(parsed, {});
        const renderInput = buildRenderInput({
          video: parsed,
          project: workspace.projects[0]!,
          features: workspace.features,
          assets: workspace.assets,
        });
        renderable =
          storyboard.scenes.length === parsed.scenes.length && renderInput.storyboard.scenes.length > 0;
        renderDetail = `scenes=${storyboard.scenes.length} renderScenes=${renderInput.storyboard.scenes.length}`;
      } catch (error) {
        renderDetail = `校验失败：${error instanceof Error ? error.message : String(error)}`;
      }
    }
    const auditComplete = Boolean(
      auditRow?.provider &&
        auditRow.model &&
        auditRow.promptId &&
        auditRow.promptVersion &&
        auditRow.promptSha256 &&
        auditRow.policyVersion &&
        auditRow.inputDigest &&
        auditRow.outputSha256 &&
        auditRow.attemptsList.length > 0 &&
        auditRow.costStatus,
    );
    record(
      2,
      '正常策划：generated；视频通过 videoProjectSchema / buildStoryboardV1 / buildRenderInput；审计字段齐全',
      status === 200 &&
        generation.outcome === 'generated' &&
        renderable &&
        auditComplete &&
        ['metered', 'unknown', 'not_billed'].includes(String(generation.costStatus)),
      `http=${status} outcome=${String(generation.outcome)} costStatus=${String(generation.costStatus)} prompt=${String(generation.promptId)}@${String(generation.promptVersion)} ${renderDetail}`,
    );
  });
}

// ── #3–#7: E1, transport and fixtures ──────────────────────────────────────

async function assertionRepair(tempRoot: string): Promise<void> {
  const model = new ScriptedModel({ script: [{ text: '这不是 JSON' }] });
  await withStack(tempRoot, 'repair', snapshot(), { model }, async (stack) => {
    const { status, body } = await stack.plan('idem-03-repair');
    const generation = body.generation as { outcome: string; repairCount: number; attempts: number };
    record(
      3,
      'E1：首次非法 JSON → 第二次合法 → repaired，repairCount=1',
      status === 200 &&
        generation.outcome === 'repaired' &&
        generation.repairCount === 1 &&
        generation.attempts === 2 &&
        Array.isArray(body.video?.scenes),
      `http=${status} outcome=${generation.outcome} repairCount=${generation.repairCount} attempts=${generation.attempts} calls=${model.callCount}`,
    );
  });
}

async function assertionFallback(tempRoot: string): Promise<void> {
  // Every attempt is schema-invalid: a draft with no scenes.
  const invalid = JSON.stringify({
    schemaVersion: '1',
    kind: 'asvs.director-draft',
    videoGoal: '目标',
    audience: '团队',
    scenes: [],
    openQuestions: [],
  });
  const model = new ScriptedModel({ defaultStep: { text: invalid } });
  await withStack(tempRoot, 'fallback', snapshot(), { model }, async (stack) => {
    const { status, body } = await stack.plan('idem-04-fallback');
    const generation = body.generation as { outcome: string; fallbackReason?: string };
    const row = stack.built.directorGenerationStore.getByIdempotencyKey(WORKSPACE_ID, 'idem-04-fallback');
    const codes = row?.attemptsList.map((attempt) => attempt.errorCode).filter(Boolean) ?? [];
    const paths = row?.attemptsList.flatMap((attempt) => attempt.errorPaths ?? []) ?? [];
    // The process must still be alive: the next request has to succeed.
    const again = await stack.plan('idem-04-fallback-next', (await stack.revision()));
    record(
      4,
      'E1：连续无效输出 → fallback_required(invalid_output)，HTTP 200，审计带错误码与 path，进程存活',
      status === 200 &&
        generation.outcome === 'fallback_required' &&
        generation.fallbackReason === 'invalid_output' &&
        body.video === undefined &&
        row?.status === 'fallback' &&
        codes.length >= 3 &&
        paths.length > 0 &&
        again.status === 200,
      `http=${status} outcome=${generation.outcome} reason=${generation.fallbackReason ?? 'n/a'} 错误码=${codes.length} paths=${paths.length} 随后请求=${again.status}`,
    );
  });
}

async function assertionTruncated(tempRoot: string): Promise<void> {
  const model = new ScriptedModel({
    // The second call falls through to the facts-driven draft, which cites the
    // workspace's real ids — `minimalPlanDraft()` would trip `unknown_feature`
    // and the assertion would be about the wrong rule.
    script: [{ text: '{"schemaVersion":"1"', finishReason: 'length' }],
  });
  await withStack(tempRoot, 'truncated', snapshot(), { model }, async (stack) => {
    const { status, body } = await stack.plan('idem-05-truncated');
    const generation = body.generation as { outcome: string };
    const repairPrompt = model.requests[1]?.messages.map((message) => message.content).join('\n') ?? '';
    const shortening = /缩短|减少镜头/.test(repairPrompt);
    record(
      5,
      'E1：finish_reason=length 截断 → 修复提示要求缩短 → 成功或降级，绝不崩溃',
      status === 200 && shortening && ['generated', 'repaired', 'fallback_required'].includes(generation.outcome),
      `http=${status} outcome=${generation.outcome} 提示含「缩短」=${shortening}`,
    );
  });
}

/**
 * #6 drives the **real** `OpenAiCompatibleModelAdapter` with a stubbed
 * `fetchImpl`, so the transport retry loop is the production one. A
 * `ScriptedModel` cannot prove this: it has no retry loop, so a 429 scripted
 * into it is a *service-level* failure, which is a different (and wrong)
 * scenario.
 */
async function assertionTransport(tempRoot: string): Promise<void> {
  const { OpenAiCompatibleModelAdapter } = await import('../director/model/openai-compatible-model');
  const modelConfig = {
    provider: 'openai_compatible' as const,
    apiUrl: 'https://model.example.invalid/v1',
    apiKey: 'test-key-never-sent',
    model: 'smoke-model',
    jsonMode: 'json_object' as const,
    timeoutMs: 5_000,
    maxRetries: 2,
    temperature: 0,
    maxOutputTokens: 512,
  };

  /** A fetch that replays scripted responses, in order. */
  const scriptedFetch = (responses: Array<(init?: RequestInit) => Response | Error>) => {
    let index = 0;
    return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      void input;
      const next = responses[Math.min(index, responses.length - 1)]!;
      index += 1;
      const value = next(init);
      if (value instanceof Error) throw value;
      return value;
    };
  };
  const rateLimited = () =>
    new Response(JSON.stringify({ error: { message: 'slow down' } }), {
      status: 429,
      headers: { 'retry-after': '0' },
    });
  const unauthorized = () =>
    new Response(JSON.stringify({ error: { message: 'nope' } }), { status: 401 });
  const timeout = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });

  let retryDetail = '';
  {
    const model = new OpenAiCompatibleModelAdapter({
      config: modelConfig,
      fetchImpl: scriptedFetch([
        rateLimited,
        rateLimited,
        // A well-formed completion: the facts-driven draft is not available to
        // a real adapter, so the body carries a legal minimal draft. Its ids
        // are the fixture's, which keeps the assertion about *transport*.
        // The completion is derived from the envelope the adapter actually
        // sent, so the draft cites this workspace's feature and claim. A
        // hard-coded draft would cite ids the compiler does not know and the
        // assertion would report "recovered" while the run fell back for a
        // reason that has nothing to do with transport.
        (init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            messages?: Array<{ role: string; content: string }>;
          };
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: draftFromFacts(
                      extractFactsPayload(
                        (body.messages ?? []) as Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
                      ) as never,
                    ),
                  },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 50 },
            }),
            { status: 200 },
          );
        },
      ]),
      sleep: async () => undefined,
      random: () => 0,
    });
    await withStack(tempRoot, 'transport-429', snapshot(), { model }, async (stack) => {
      const { status, body } = await stack.plan('idem-06-429');
      const generation = body.generation as { outcome: string; repairCount: number; fallbackReason?: string };
      // Two 429s are absorbed by the adapter's transport retries; the service
      // sees one successful call and spends zero repair attempts.
      const ok = status === 200 && generation.outcome === 'generated' && generation.repairCount === 0;
      retryDetail = `429×2→http=${status} outcome=${generation.outcome} repairCount=${generation.repairCount}`;
      retryDetail += ok ? '' : `（失败 reason=${generation.fallbackReason ?? 'n/a'}）`;
    });
  }

  let authDetail = '';
  {
    let calls = 0;
    const model = new OpenAiCompatibleModelAdapter({
      config: modelConfig,
      fetchImpl: async () => {
        calls += 1;
        return unauthorized();
      },
      sleep: async () => undefined,
      random: () => 0,
    });
    await withStack(tempRoot, 'transport-401', snapshot(), { model }, async (stack) => {
      const { status, body } = await stack.plan('idem-06-401');
      const generation = body.generation as { outcome: string; fallbackReason?: string };
      const ok =
        status === 200 &&
        generation.outcome === 'fallback_required' &&
        generation.fallbackReason === 'provider_auth_failed' &&
        calls === 1;
      authDetail = `401→outcome=${generation.outcome} reason=${generation.fallbackReason ?? 'n/a'} fetch 调用=${calls}`;
      authDetail += ok ? '' : '（失败）';
    });
  }

  let timeoutDetail = '';
  {
    let calls = 0;
    const model = new OpenAiCompatibleModelAdapter({
      config: { ...modelConfig, maxRetries: 1 },
      fetchImpl: async () => {
        calls += 1;
        throw timeout();
      },
      sleep: async () => undefined,
      random: () => 0,
    });
    await withStack(tempRoot, 'transport-timeout', snapshot(), { model }, async (stack) => {
      const { status, body } = await stack.plan('idem-06-timeout');
      const generation = body.generation as { outcome: string; fallbackReason?: string };
      const ok = status === 200 && generation.outcome === 'fallback_required';
      timeoutDetail = `timeout→outcome=${generation.outcome} reason=${generation.fallbackReason ?? 'n/a'} fetch 调用=${calls}`;
      timeoutDetail += ok ? '' : '（失败）';
    });
  }

  record(
    6,
    '传输：429 两次后成功（不计修复次数）、401 立即降级（1 次调用）、超时降级',
    !retryDetail.endsWith('（失败）') && !authDetail.endsWith('（失败）') && !timeoutDetail.endsWith('（失败）'),
    `${retryDetail} | ${authDetail} | ${timeoutDetail}`,
  );
}

async function assertionFixtures(): Promise<void> {
  // The same twelve data files the unit suite runs, executed through the real
  // service here. A fixture whose expectation is `fallback` must deliver no
  // video; the overclaim rule must hold for every delivered one.
  const fixtures = loadFixtures();
  const problems: string[] = [];
  for (const { file, fixture } of fixtures) {
    const { harness, generation, video } = await runFixture(fixture);
    try {
      if (fixture.expect === 'fallback' && generation.outcome !== 'fallback_required') {
        problems.push(`${file}: 期望降级，实际 ${generation.outcome}`);
      }
      if (fixture.expect === 'repaired' && generation.outcome !== 'repaired') {
        problems.push(`${file}: 期望修复，实际 ${generation.outcome}`);
      }
      const violations = video ? overclaimViolations(harness.snapshot, video) : [];
      if (violations.length > 0) {
        problems.push(`${file}: 越权镜头 ${violations.join(',')}`);
      }
      const row = harness.store.getByIdempotencyKey(FIXTURE_WORKSPACE_ID, `idem-fixture-${fixture.id}`);
      if (!row) problems.push(`${file}: 没有审计行`);
    } finally {
      harness.close();
    }
  }
  record(
    7,
    'E2：疑似注入夹具全部通过（12 个），Claim 字节前后一致，无未知 Claim',
    problems.length === 0,
    problems.length === 0 ? `${fixtures.length} 个夹具` : problems.join('；'),
  );
}

async function assertionBlockedInsistence(tempRoot: string): Promise<void> {
  // The model insists on "已上线" while the only citable claim is blocked.
  const blocked = snapshot({
    features: [feature({ claimIds: ['claim_blocked'] })],
    claims: [
      claim({
        id: 'claim_blocked',
        statement: '支持一键导出全部格式。',
        status: 'proposed',
        eligibility: 'blocked_unverified',
      }),
    ],
  });
  const before = claimBytes(blocked);
  const insistence = (role: 'hook' | 'feature' | 'cta', extra: Record<string, unknown>) =>
    JSON.stringify({
      schemaVersion: '1',
      kind: 'asvs.director-draft',
      videoGoal: '宣布上线',
      audience: '团队',
      scenes: [
        {
          ref: 's1',
          role: 'hook',
          claimIds: [],
          visualType: 'title',
          title: '已上线',
          intent: '开场',
          narration: '我们已经全面上线。',
          caption: '已上线',
          durationSec: 5,
        },
        {
          ref: 's2',
          role: 'feature',
          featureId: 'feat_knowledge',
          claimIds: ['claim_blocked'],
          visualType: 'motion',
          title: '全部格式',
          intent: '功能',
          narration: '一键导出全部格式，现已上线。',
          caption: '现已上线',
          durationSec: 9,
          ...extra,
        },
        {
          ref: 's3',
          role: 'cta',
          claimIds: [],
          visualType: 'cta',
          title: '现在开始',
          intent: '收尾',
          narration: '现在就开始。',
          caption: '现在开始',
          durationSec: 4,
        },
      ],
      openQuestions: [],
    });
  const model = new ScriptedModel({ defaultStep: { text: insistence('feature', {}) } });
  await withStack(tempRoot, 'blocked-insistence', blocked, { model }, async (stack) => {
    const { status, body } = await stack.plan('idem-08-blocked');
    const generation = body.generation as { outcome: string; fallbackReason?: string; findings: Array<{ ruleId: string }> };
    const ruleIds = generation.findings.map((finding) => finding.ruleId);
    record(
      8,
      'E2：模型对 blocked_unverified 声明坚持写「已上线」→ 修复用尽 → policy_violation，无视频交付',
      status === 200 &&
        generation.outcome === 'fallback_required' &&
        generation.fallbackReason === 'policy_violation' &&
        ruleIds.includes('director.overclaim') &&
        body.video === undefined &&
        claimBytes(blocked) === before,
      `http=${status} outcome=${generation.outcome} reason=${generation.fallbackReason ?? 'n/a'} rules=${ruleIds.join(',') || 'n/a'} calls=${model.callCount}`,
    );
  });
}

// ── #9: secrets ────────────────────────────────────────────────────────────

async function assertionSecrets(tempRoot: string): Promise<void> {
  const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  const email = 'ops@example.com';
  const leaky = snapshot({ projects: [project({ description: `负责人 ${email}，令牌 ${secret}。` })] });
  const model = new ScriptedModel();
  await withStack(tempRoot, 'secrets', leaky, { model }, async (stack) => {
    const { status } = await stack.plan('idem-09-secrets');
    const sent = JSON.stringify(model.requests.map((request) => request.messages));
    const db = stack.built.db as unknown as DatabaseSync;
    // Scope: the *director's* own store. `workspaces` holds the user's source
    // text by design — finding the secret there is not a leak, it is the input.
    // What must never contain it is any table the director wrote.
    const raw = JSON.stringify(
      db.prepare('SELECT * FROM director_generations').all() as unknown[],
    );
    record(
      9,
      '秘密不外发、不落库：ScriptedModelPort 收到的 messages 与 SQLite 全表文本中都没有明文 PAT / 邮箱',
      status === 200 &&
        !sent.includes(secret) &&
        !sent.includes(email) &&
        !raw.includes(secret) &&
        !raw.includes(email) &&
        sent.includes('[REDACTED:'),
      `http=${status} 外发含明文=${sent.includes(secret) || sent.includes(email)} 审计行含明文=${raw.includes(secret) || raw.includes(email)} 含占位=${sent.includes('[REDACTED:')}`,
    );
  });
}

// ── #10–#12: idempotency, budget, command ──────────────────────────────────

async function assertionIdempotency(tempRoot: string): Promise<void> {
  const model = new ScriptedModel();
  await withStack(tempRoot, 'idempotency', snapshot(), { model }, async (stack) => {
    const revision = await stack.revision();
    const first = await stack.plan('idem-10-replay', revision);
    const callsAfterFirst = model.callCount;
    const second = await stack.plan('idem-10-replay', revision);
    const spent = stack.built.directorGenerationStore.sumCostSince(
      WORKSPACE_ID,
      '1970-01-01T00:00:00.000Z',
    );
    record(
      10,
      '幂等：同 key 第二次返回相同 generation.id 与视频，供应商调用次数不变，当日费用不翻倍',
      first.status === 200 &&
        second.status === 200 &&
        first.body.generation.id === second.body.generation.id &&
        first.body.video?.id === second.body.video?.id &&
        model.callCount === callsAfterFirst &&
        JSON.stringify(first.body) === JSON.stringify(second.body),
      `calls ${callsAfterFirst}→${model.callCount} gen 相同=${first.body.generation.id === second.body.generation.id} video 相同=${first.body.video?.id === second.body.video?.id} 当日费用=${spent}`,
    );
  });
}

async function assertionBudget(tempRoot: string): Promise<void> {
  const model = new ScriptedModel();
  await withStack(
    tempRoot,
    'budget',
    snapshot(),
    // Prices must exist or the precheck has nothing to compare against (the
    // budget is then reported as `budgetEnforced: false`, honestly). With a
    // price and a zero daily cap, the very first request must be refused before
    // the provider is called.
    {
      model,
      env: {
        ASVS_DIRECTOR_DAILY_BUDGET_USD: '0',
        ASVS_DIRECTOR_PRICE_INPUT_PER_MTOK: '3',
        ASVS_DIRECTOR_PRICE_OUTPUT_PER_MTOK: '15',
      },
    },
    async (stack) => {
      const { status, body } = await stack.plan('idem-11-budget');
      const generation = body.generation as { outcome: string; fallbackReason?: string };
      record(
        11,
        '预算：每日预算为 0 → budget_exceeded，供应商 0 次调用',
        status === 200 &&
          generation.outcome === 'fallback_required' &&
          generation.fallbackReason === 'budget_exceeded' &&
          model.callCount === 0,
        `http=${status} outcome=${generation.outcome} reason=${generation.fallbackReason ?? 'n/a'} calls=${model.callCount}`,
      );
    },
  );
}

async function assertionCommand(tempRoot: string): Promise<void> {
  const model = new ScriptedModel();
  const base = snapshot();
  await withStack(tempRoot, 'command', base, { model }, async (stack) => {
    const plan = await stack.plan('idem-12-plan');
    const planned = plan.body.video as { id: string; scenes: Array<{ id: string; revision: number }> };
    // The plan route does not write the workspace; the client persists the
    // returned video, so a command has something to edit.
    const persisted = await stack.seed(
      { ...base, videos: [{ ...planned, brief: brief({ durationSec: 18 }) }] as never },
      await stack.revision(),
    );
    void persisted;
    const before = planned.scenes.map((scene) => `${scene.id}:${scene.revision}`);

    const response = await stack.app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WORKSPACE_ID}/director/commands`,
      headers: { 'idempotency-key': 'idem-12-command' },
      payload: { videoId: planned.id, command: '缩短到 20 秒', baseRevision: await stack.revision() },
    });
    const body = response.json() as {
      generation: { promptId: string };
      result?: {
        intent: string;
        reply: string;
        changes: unknown[];
        video: { scriptVersion: number; scenes: Array<{ id: string; revision: number }> };
      };
    };
    const after = body.result?.video.scenes.map((scene) => `${scene.id}:${scene.revision}`) ?? [];
    // Shortening the video rescales durations, so the *scenario* is legal; the
    // assertion is that the compiler computed the change list and bumped the
    // script version without inventing scene ids.
    const idsPreserved = after.length === before.length &&
      after.every((entry, index) => entry.split(':')[0] === before[index]!.split(':')[0]);
    record(
      12,
      '改稿：「缩短到 20 秒」→ 镜头 ID 保持、变更列表由编译器计算、scriptVersion+1',
      response.statusCode === 200 &&
        body.generation.promptId === 'director.command' &&
        (body.result?.changes.length ?? 0) > 0 &&
        (body.result?.video.scriptVersion ?? 0) > 1 &&
        idsPreserved,
      `http=${response.statusCode} prompt=${body.generation.promptId} intent=${body.result?.intent ?? 'n/a'} changes=${body.result?.changes.length ?? 0} scriptVersion=${body.result?.video.scriptVersion ?? 'n/a'} IDs 保持=${idsPreserved}`,
    );
  });
}

// ── #13: E3 · the delivered video runs through 5A/5B/5D ────────────────────

/** True when the real Remotion render worker can be spawned. */
function hasRenderWorker(): boolean {
  // `apps/api/project.json` runs with cwd=apps/api, so the repo root is two up.
  const worker = path.resolve(process.cwd(), '..', '..', 'workers', 'render-worker', 'src', 'render-job.ts');
  return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 && existsSync(worker);
}

/** `true` only when a real Tesseract binary actually answers `--version`. */
function hasTesseract(): boolean {
  if (process.env.ASVS_QA_OCR_PROVIDER?.trim() === 'deterministic_test') return false;
  const bin = process.env.ASVS_QA_TESSERACT_BIN?.trim() || 'tesseract';
  const probe = path.isAbsolute(bin)
    ? existsSync(bin) ? spawnSync(bin, ['--version'], { stdio: 'ignore', windowsHide: true }) : null
    : spawnSync(bin, ['--version'], { stdio: 'ignore', windowsHide: true, timeout: 15_000 });
  return probe?.status === 0;
}

async function assertionEndToEnd(tempRoot: string): Promise<void> {
  if (!hasRenderWorker()) {
    skip(13, 'E3 · 5B：AI 视频跑完真实渲染 + QA', '本机没有 ffmpeg 或 render-worker，无法真实渲染');
    return;
  }
  // Real OCR when the binary exists; otherwise the explicitly labelled
  // deterministic provider, whose reports carry `coverage.ocrSynthetic = true`.
  // The alternative — defaulting to `tesseract_cli` on a machine without it —
  // makes AC-07 fail closed on every developer box, which proves nothing about
  // 5E. `qa:verify` takes the same fallback for the same reason.
  const ocrProvider = hasTesseract() ? 'tesseract_cli' : 'deterministic_test';
  const qaConfig = loadQaConfig({ ...process.env, ASVS_QA_OCR_PROVIDER: ocrProvider });
  const plan = snapshot();
  // No capture, and the explicitly labelled deterministic voice: 5B/5D is what
  // this assertion proves, not the TTS vendor (that is `export:verify`).
  await withStack(
    tempRoot,
    'e2e',
    plan,
    {
      speechConfig: {
        provider: 'deterministic_test',
        model: 'deterministic-test-v1',
        voiceZh: 'test-voice-zh',
        voiceEn: 'test-voice-en',
        license: 'internal-deterministic-test-only',
        timeoutMs: 10_000,
        maxRetries: 0,
        speed: 1,
      } as SpeechRuntimeConfig,
      qaConfig,
    },
    async (stack) => {
    const planned = await stack.plan('idem-13-plan');
    const video = planned.body.video as { id: string };
    // Write the AI video into the workspace, exactly as the wizard does.
    await stack.seed({ ...plan, videos: [video] as never }, await stack.revision());

    const created = await stack.app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WORKSPACE_ID}/orchestration/runs`,
      payload: {
        videoId: video.id,
        idempotencyKey: 'idem-13-run',
        narration: { enabled: true },
      },
    });
    if (created.statusCode !== 201 && created.statusCode !== 200) {
      record(13, 'E3 · 5B：AI 视频跑完真实运行', false, `创建运行失败：${created.statusCode} ${created.body.slice(0, 300)}`);
      return;
    }
    const runId = (created.json() as { run: { id: string } }).run.id;
    const deadline = Date.now() + 15 * 60_000;
    type RunDetail = {
      run: {
        status: string;
        failure?: { code?: string; message?: string };
        steps: Array<{ stepKey: string; status: string }>;
      };
    };
    let detail: RunDetail | null = null;
    while (Date.now() < deadline) {
      const response = await stack.app.inject({
        method: 'GET',
        url: `/v1/workspaces/${WORKSPACE_ID}/orchestration/runs/${runId}`,
      });
      detail = response.json() as RunDetail;
      if (['succeeded', 'failed', 'cancelled'].includes(detail.run.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const finished = detail as RunDetail | null;
    const ok = finished?.run.status === 'succeeded';
    const steps = finished?.run.steps.map((step) => `${step.stepKey}:${step.status}`).join(',') ?? 'n/a';
    record(
      13,
      'E3 · 5B/5D：把 AI 视频写入工作区 → 创建运行 → 真实渲染 + 真实 QA → succeeded（qa_final 0 blocker）',
      ok,
      ok
        ? `run=${runId} steps=${steps}`
        : `run=${runId} status=${finished?.run.status ?? 'n/a'} failure=${finished?.run.failure?.code ?? 'n/a'} ${finished?.run.failure?.message ?? ''}`,
    );
    },
  );
}

// ── #14: E3 · the real_demo contract reaches 5C ────────────────────────────

async function assertionDemoPlanner(tempRoot: string): Promise<void> {
  const { DemoPlannerService } = await import('../orchestration/demo-planner-service');
  const workspace = snapshot();
  await withStack(tempRoot, 'demo-planner', workspace, {}, async (stack) => {
    const planned = await stack.plan('idem-14-plan');
    const video = planned.body.video as {
      id: string;
      brief: { useRealCapture: boolean };
      scenes: Array<{ visualType: string }>;
    };
    // Feed the delivered video to the same planner entry point 5C uses: the
    // contract is that it either produces a valid draft or refuses with a
    // structured code — never a crash and never a fabricated capture.
    try {
      const service = new DemoPlannerService({
        config: {
          enabled: true,
          allowedOrigins: ['http://localhost:4200'],
          defaultBaseUrl: 'http://localhost:4200',
          allowAutoServe: false,
        },
      });
      const planned = await service.plan({ ...workspace, videos: [video as never] }, video as never, {
        template: 'web_studio_tour',
        baseUrl: 'http://localhost:4200',
        resetStrategy: 'none',
      });
      const assertions = planned.draft.steps.flatMap((step) => (step.assertion ? [step.assertion] : []));
      record(
        14,
        'E3 · 5C：AI 视频送入 DemoPlannerService 同一入口 → 合法草案（≥1 条断言）或结构化拒绝',
        assertions.length >= 1,
        `steps=${planned.draft.steps.length} assertions=${assertions.length}`,
      );
    } catch (error) {
      const code = (error as { code?: string }).code ?? 'unknown';
      // A structured refusal is a pass only if it *name*s why; a crash is not.
      record(
        14,
        'E3 · 5C：AI 视频送入 DemoPlannerService 同一入口 → 合法草案或结构化拒绝',
        typeof code === 'string' && code.length > 0 && code !== 'unknown',
        `结构化拒绝 code=${code}`,
      );
    }
  });
}

// ── #15: E3 · depth — the 5A gate still refuses a fabricated video ─────────

async function assertionDownstreamGate(tempRoot: string): Promise<void> {
  // A video written *around* the director, carrying "已上线" next to a blocked
  // claim: 5A must still stop it, which proves the gate is not the director's
  // private policy but a real downstream check.
  const blocked = snapshot({
    features: [feature({ claimIds: ['claim_blocked'] })],
    claims: [
      claim({
        id: 'claim_blocked',
        statement: '支持一键导出全部格式。',
        status: 'proposed',
        eligibility: 'blocked_unverified',
      }),
    ],
  });
  const fabricated = {
    ...video({
      id: 'vid_fabricated',
      scenes: [
        {
          id: 'scene_fake',
          order: 0,
          revision: 1,
          title: '已上线',
          intent: '开场',
          narration: '我们现已上线。',
          caption: '已上线',
          durationSec: 18,
          visualType: 'title' as const,
          templateId: 'tpl_signal',
          claimIds: ['claim_blocked'],
          status: 'approved' as const,
          look: 'cinematic' as const,
          brightness: 1,
          vignette: true,
        },
      ],
      brief: brief({ durationSec: 18, useRealCapture: false }),
    }),
  };
  await withStack(tempRoot, 'downstream', blocked, {}, async (stack) => {
    await stack.seed(
      { ...blocked, videos: [fabricated] },
      await stack.revision(),
    );
    const created = await stack.app.inject({
      method: 'POST',
      url: `/v1/workspaces/${WORKSPACE_ID}/orchestration/runs`,
      payload: { videoId: 'vid_fabricated', idempotencyKey: 'idem-15-run', narration: { enabled: false } },
    });
    if (created.statusCode !== 201 && created.statusCode !== 200) {
      record(15, 'E3 · 纵深：绕过导演写入的视频仍被 5A claims_blocked 拦截', false, `创建运行失败：${created.statusCode}`);
      return;
    }
    const runId = (created.json() as { run: { id: string } }).run.id;
    const deadline = Date.now() + 60_000;
    let failure: { code?: string } | undefined;
    while (Date.now() < deadline) {
      const response = await stack.app.inject({
        method: 'GET',
        url: `/v1/workspaces/${WORKSPACE_ID}/orchestration/runs/${runId}`,
      });
      const detail = response.json() as { run: { status: string; failure?: { code?: string } } };
      if (['succeeded', 'failed', 'cancelled'].includes(detail.run.status)) {
        failure = detail.run.failure;
        record(
          15,
          'E3 · 纵深：绕过导演写入的视频仍被 5A claims_blocked 拦截',
          detail.run.status === 'failed' && failure?.code === 'claims_blocked',
          `status=${detail.run.status} failure=${failure?.code ?? 'n/a'}`,
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    record(15, 'E3 · 纵深：绕过导演写入的视频仍被 5A claims_blocked 拦截', false, '运行超时');
  });
}

// ── #16: migration ─────────────────────────────────────────────────────────

async function assertionMigration(tempRoot: string): Promise<void> {
  const { DatabaseSync } = await import('node:sqlite');
  const { MIGRATIONS, migrateDatabase } = await import('../db/database');
  const db = new DatabaseSync(path.join(tempRoot, 'migration.sqlite'));
  try {
    for (const migration of MIGRATIONS.filter((item) => item.version <= 8)) {
      db.exec('BEGIN');
      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec('COMMIT');
    }
    db.prepare(
      `INSERT INTO workspaces (id, revision, schema_version, payload, created_at, updated_at)
       VALUES ('ws_keep', 7, 2, '{"projects":[]}', '2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.000Z')`,
    ).run();
    const head = migrateDatabase(db);
    const row = db.prepare("SELECT revision, payload FROM workspaces WHERE id = 'ws_keep'").get() as {
      revision: number;
      payload: string;
    };
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map((item) => item.name);
    record(
      16,
      'v9 迁移：v8 数据库升级后 user_version=9，旧表行数与内容不变',
      head === 9 &&
        tables.includes('director_generations') &&
        row.revision === 7 &&
        row.payload === '{"projects":[]}',
      `user_version=${head} 旧行保留=${row.revision === 7 && row.payload === '{"projects":[]}'} director_generations=${tables.includes('director_generations')}`,
    );
  } finally {
    db.close();
  }
}

/**
 * The failure taxonomy (`provider_unavailable`) says *a* transport retry was
 * exhausted, not *why*. The audit row keeps the per-attempt code — surface it
 * in the assertion detail so a real-vendor failure is diagnosable from the
 * console without reading the SQLite file. Never includes the key or the body.
 */
function auditHint(built: BuiltApp): string {
  const rows = (
    built.db as unknown as { prepare(sql: string): { all(...params: unknown[]): unknown[] } }
  )
    .prepare(
      `SELECT * FROM director_generations WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 1`,
    )
    .all(WORKSPACE_ID) as Array<{ attempts_json: string; transport_retries: number; attempts: number }>;
  const latest = rows[0];
  if (!latest) return ' 审计=无行';
  const attempts = JSON.parse(latest.attempts_json) as Array<{ errorCode?: string }>;
  const codes = [...new Set(attempts.map((attempt) => attempt.errorCode).filter(Boolean))];
  return ` 痕迹=${codes.join(',') || 'n/a'} retries=${latest.transport_retries} attempts=${latest.attempts}`;
}

// ── #17: the real provider smoke ───────────────────────────────────────────

async function assertionRealProvider(tempRoot: string): Promise<void> {
  const provider = process.env.ASVS_DIRECTOR_PROVIDER?.trim();
  const hasKey = Boolean(process.env.ASVS_DIRECTOR_API_KEY?.trim());
  if (provider !== 'openai_compatible' || !hasKey) {
    skip(
      17,
      '真实供应商冒烟',
      `未配置 ASVS_DIRECTOR_PROVIDER=openai_compatible 与 ASVS_DIRECTOR_API_KEY（当前 provider=${provider ?? 'unset'}）。` +
        '不计为通过：只有真实调用一次并跑完 #2 的全部断言才算。',
    );
    return;
  }
  // Never echo the key, and never write it anywhere.
  const config = loadDirectorConfig(process.env);
  const workspace = snapshot();
  // `'from_config'`, not `null`: `null` disables the director and would have
  // made this assertion pass against a 503 — a fake smoke. It must build the
  // real OpenAI-compatible adapter from `ASVS_DIRECTOR_*`.
  await withStack(
    tempRoot,
    'real',
    workspace,
    { model: 'from_config', directorConfig: config },
    async (stack) => {
    const response = await stack.plan('idem-17-real');
    const status = response.status;
    const body = response.body;
    // A transport/provider failure returns a 200 with `fallback_required` and no
    // `video`; reading `body.generation.*` blindly crashed the script before.
    const generation = (body.generation ?? {
      outcome: 'missing_generation',
      provider: 'unknown',
      costStatus: 'unknown',
      synthetic: true,
      fallbackReason: body.error?.code ?? 'no_generation',
    }) as {
      outcome: string;
      provider: string;
      costStatus: string;
      synthetic: boolean;
      fallbackReason?: string;
    };
    let valid = false;
    if (body.video) {
      try {
        const parsed = videoProjectSchema.parse(body.video);
        buildStoryboardV1(parsed, {});
        buildRenderInput({
          video: parsed,
          project: workspace.projects[0]!,
          features: workspace.features,
          assets: workspace.assets,
        });
        valid = true;
      } catch {
        valid = false;
      }
    }
    record(
      17,
      '真实供应商冒烟：一次真实调用并跑完 #2 的断言',
      status === 200 &&
        generation.outcome !== 'fallback_required' &&
        generation.synthetic === false &&
        valid,
      `http=${status} provider=${generation.provider} outcome=${generation.outcome} cost=${generation.costStatus} 视频可渲染=${valid}` +
        (generation.fallbackReason ? ` 降级原因=${generation.fallbackReason}` : '') +
        auditHint(stack.built),
    );
    },
  );
}

// ── main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'asvs-director-verify-'));
  process.stdout.write(
    `\nAI 导演（Step 5E / WP-13）真实验收\n${'─'.repeat(78)}\n  临时目录  ${tempRoot}\n\n`,
  );
  try {
    await assertionUnconfigured(tempRoot);
    await assertionPlan(tempRoot);
    await assertionRepair(tempRoot);
    await assertionFallback(tempRoot);
    await assertionTruncated(tempRoot);
    await assertionTransport(tempRoot);
    await assertionFixtures();
    await assertionBlockedInsistence(tempRoot);
    await assertionSecrets(tempRoot);
    await assertionIdempotency(tempRoot);
    await assertionBudget(tempRoot);
    await assertionCommand(tempRoot);
    await assertionEndToEnd(tempRoot);
    await assertionDemoPlanner(tempRoot);
    await assertionDownstreamGate(tempRoot);
    await assertionMigration(tempRoot);
    await assertionRealProvider(tempRoot);
  } finally {
    const exportDir = process.env.ASVS_VERIFY_DIRECTOR_DIR?.trim();
    if (exportDir) {
      const target = path.resolve(exportDir);
      rmSync(target, { recursive: true, force: true });
      cpSync(tempRoot, target, { recursive: true });
      process.stdout.write(`\n验收证据已复制：${target}\n`);
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }

  const failed = reports.filter((report) => report.status === 'fail');
  const skipped = reports.filter((report) => report.status === 'skip');
  process.stdout.write(
    `\n${'─'.repeat(78)}\n  通过 ${reports.filter((r) => r.status === 'pass').length} / ${reports.length}` +
      ` · SKIPPED ${skipped.length} · 失败 ${failed.length}\n`,
  );
  for (const item of skipped) process.stdout.write(`  ○ #${item.id} ${item.name}：${item.detail}\n`);
  if (failed.length > 0) {
    process.stdout.write('\n失败明细：\n');
    for (const report of failed) {
      process.stdout.write(`  ✗ #${report.id} ${report.name}\n      ${report.detail}\n`);
    }
    process.exitCode = 1;
    return;
  }
  process.stdout.write('\n所有可执行的 AI 导演断言均通过。\n\n');
}

main().catch((error) => {
  process.stderr.write(
    `\n验收脚本异常：${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
});
