import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { ZodError, z } from 'zod';
import {
  STUDIO_SNAPSHOT_VERSION,
  WorkspaceImportError,
  buildWorkspaceExport,
  normalizeWorkspacePayload,
  workspaceExportFileName,
  workspacePutRequestSchema,
} from '@asvs/domain';
import type {
  GitHubReadOnlyPort,
  KnowledgeIndexPort,
  PRDiscoveryPort,
  SpeechHealth,
  SpeechRuntimeConfig,
} from '@asvs/ports';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CaptureJobExecutorPort,
  OrchestrationServicePort,
  QaRuntimeConfig,
  QaRunnerPort,
  RenderJobExecutorPort,
} from '@asvs/ports';
import { loadCaptureConfig, loadDirectorConfig, loadQaConfig, loadSpeechConfig } from './config';
import { openDatabase } from './db/database';
import { ExportBundleStore } from './db/export-bundle-store';
import { SqliteOrchestrationStore } from './db/orchestration-store';
import { QaReportStore } from './db/qa-report-store';
import { DirectorGenerationStore } from './db/director-generation-store';
import { DirectorService } from './director/director-service';
import { createModelPort } from './director/model';
import { promptVersions } from './director/prompts/registry';
import type { DirectorRuntimeConfig } from './director/types';
import type { ModelPort } from '@asvs/ports';
import { registerDirectorRoutes } from './routes/director';
import { createQaRunner } from './qa';
import { CaptureProcessExecutor } from './orchestration/capture-process-executor';
import { Orchestrator } from './orchestration/orchestrator';
import { RenderProcessExecutor } from './orchestration/render-process-executor';
import type { CaptureServiceConfig } from './orchestration/demo-planner-service';
import { registerOrchestrationRoutes } from './routes/orchestration';
import {
  SpeechCacheStore,
  SpeechService,
  createSpeechPort,
  speechAudioRoot,
} from './speech';
import type { SpeechServiceOptions } from './speech/speech-service';
import { SqliteKnowledgeSnapshotStore } from './db/knowledge-store';
import { SqlitePRDiscoveryStore } from './db/pr-discovery-store';
import { SqliteWorkspaceStore } from './db/workspace-store';
import { UnconfiguredGitHubReadOnlyClient } from './github/github-app-client';
import { GitHubApiError } from './github/redact';
import { OrchestrationHttpError } from './orchestration/errors';
import { GitHubKnowledgeIndexer } from './knowledge/indexer';
import { PRDiscoveryError, PRDiscoveryService } from './knowledge/pr-discovery-service';
import { registerGitHubRoutes } from './routes/github';
import { registerKnowledgeRoutes } from './routes/knowledge';
import { registerPRDiscoveryRoutes } from './routes/pr-discovery';

export interface BuildAppOptions {
  dbPath: string;
  corsOrigins?: string[];
  logger?: boolean | { level: string };
  github?: GitHubReadOnlyPort;
  /** Defaults to a GitHub-backed indexer over the same SQLite file. */
  knowledgeIndexer?: KnowledgeIndexPort;
  /** Defaults to a deterministic service over GitHub + 4B snapshots + SQLite. */
  prDiscovery?: PRDiscoveryPort;
  /** Root for server-rendered MP4/manifest/receipt artifacts. */
  artifactDir?: string;
  /** Defaults to a real child-process render worker; tests inject a fake. */
  renderExecutor?: RenderJobExecutorPort;
  /**
   * 5C capture executor. Defaults to a real child-process browser-worker;
   * `null` disables real capture so a capture run fails closed at creation.
   */
  captureExecutor?: CaptureJobExecutorPort | null;
  /** 5C capture config; defaults to `ASVS_CAPTURE_*` env / localhost allowlist. */
  captureConfig?: CaptureServiceConfig;
  captureWorkerScript?: string;
  /** Defaults to `buildApp`'s own directory-relative repository root. */
  mediaRoot?: string;
  maxAttempts?: number;
  leaseTtlMs?: number;
  schedulerIntervalMs?: number;
  /** Test hook: pin the instance id and clock used for lease recovery. */
  orchestrationInstanceId?: string;
  orchestrationNow?: () => Date;
  /**
   * Narration synthesis (5B). Defaults to a service over the configured
   * `SpeechRuntimeConfig`; tests inject a deterministic adapter or null.
   */
  speechService?: SpeechService | null;
  /** Overrides `ASVS_TTS_*` env when building the default speech service. */
  speechConfig?: SpeechRuntimeConfig;
  /**
   * 5D · independent QA runner. Defaults to the real ffmpeg/OCR runner over
   * `qaConfig`; tests inject a deterministic double (docs/16 red line 4).
   */
  qaRunner?: QaRunnerPort | null;
  /** Overrides `ASVS_QA_*` env when building the default runner. */
  qaConfig?: QaRuntimeConfig;
  /**
   * 5E · AI Director model. Defaults to an adapter over `directorConfig`;
   * `null` disables the director (routes answer 503), tests inject a double.
   */
  directorModel?: ModelPort | null;
  /** Overrides `ASVS_DIRECTOR_*` env when building the default model. */
  directorConfig?: DirectorRuntimeConfig;
}

export interface BuiltApp {
  app: FastifyInstance;
  db: DatabaseSync;
  store: SqliteWorkspaceStore;
  knowledgeStore: SqliteKnowledgeSnapshotStore;
  knowledgeIndexer: KnowledgeIndexPort;
  prDiscoveryStore: SqlitePRDiscoveryStore;
  prDiscovery: PRDiscoveryPort;
  orchestrationStore: SqliteOrchestrationStore;
  orchestration: OrchestrationServicePort;
  orchestrator: Orchestrator;
  exportStore: ExportBundleStore;
  /** Step 5D: exposed so fixtures can seed a report the export gate accepts. */
  qaReportStore: QaReportStore;
  speech: SpeechService | null;
  speechHealth: SpeechHealth;
  /** Step 5E: exposed so verify / E2E can assert on audit rows. */
  directorGenerationStore: DirectorGenerationStore;
  director: DirectorService | null;
}

const workspaceIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'workspace id 只能包含字母、数字、_ 与 -');

function errorBody(code: string, message: string, details?: unknown) {
  return { error: { code, message, ...(details === undefined ? {} : { details }) } };
}

function parseWorkspaceId(id: string): string | null {
  const parsed = workspaceIdSchema.safeParse(id);
  return parsed.success ? parsed.data : null;
}

/**
 * Builds the Fastify instance without listening, so tests can use
 * `app.inject()` and the entrypoint can own signals/ports.
 */
export async function buildApp(options: BuildAppOptions): Promise<BuiltApp> {
  const db = openDatabase(options.dbPath);
  const store = new SqliteWorkspaceStore(db);
  const github = options.github ?? new UnconfiguredGitHubReadOnlyClient();
  const knowledgeStore = new SqliteKnowledgeSnapshotStore(db);
  const knowledgeIndexer =
    options.knowledgeIndexer ??
    new GitHubKnowledgeIndexer({ github, store: knowledgeStore });
  const prDiscoveryStore = new SqlitePRDiscoveryStore(db);
  const prDiscovery =
    options.prDiscovery ??
    new PRDiscoveryService({ github, knowledgeStore, store: prDiscoveryStore });
  const orchestrationStore = new SqliteOrchestrationStore(db);
  const exportStore = new ExportBundleStore(db);
  const artifactDir =
    options.artifactDir ?? path.resolve(path.dirname(options.dbPath), 'artifacts');
  const speech =
    options.speechService === undefined
      ? createDefaultSpeechService(db, artifactDir, options.speechConfig)
      : options.speechService;
  const captureConfig = options.captureConfig ?? loadCaptureConfig(process.env);
  const qaConfig = options.qaConfig ?? loadQaConfig(process.env);
  const qaRunner =
    options.qaRunner === undefined ? createQaRunner({ config: qaConfig }) : options.qaRunner;
  const qaReportStore = new QaReportStore(db);
  const directorConfig = options.directorConfig ?? loadDirectorConfig(process.env);
  const directorModel =
    options.directorModel === undefined
      ? createModelPort(directorConfig.model)
      : options.directorModel;
  const directorGenerationStore = new DirectorGenerationStore(db);
  const director =
    directorModel === null
      ? null
      : new DirectorService({
          config: directorConfig,
          model: directorModel,
          workspaces: store,
          generations: directorGenerationStore,
        });
  const orchestrator = new Orchestrator({
    store: orchestrationStore,
    artifactDir,
    mediaRoot: options.mediaRoot,
    loadWorkspace: (workspaceId) => store.get(workspaceId)?.workspace ?? null,
    executor: options.renderExecutor ?? new RenderProcessExecutor(),
    captureExecutor:
      options.captureExecutor === undefined
        ? new CaptureProcessExecutor(
            options.captureWorkerScript ? { workerScript: options.captureWorkerScript } : {},
          )
        : options.captureExecutor,
    captureConfig,
    speech,
    exportStore,
    qaRunner,
    qaReportStore,
    maxAttempts: options.maxAttempts,
    leaseTtlMs: options.leaseTtlMs,
    schedulerIntervalMs: options.schedulerIntervalMs,
    instanceId: options.orchestrationInstanceId,
    now: options.orchestrationNow,
  });
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 8 * 1024 * 1024,
  });

  await app.register(cors, {
    origin: options.corsOrigins ?? true,
    // @fastify/cors defaults to `GET,HEAD,POST`, which makes the browser's
    // preflight reject every PUT before it is sent. Both `PUT /v1/workspaces/:id`
    // (sync save) and `PUT /runs/:runId/demo-plan` (Gate 2 plan edit) are real
    // browser writes, so the preflight must name PUT explicitly.
    methods: ['GET', 'HEAD', 'POST', 'PUT'],
  });

  app.addHook('onClose', async () => {
    // Stop the scheduler and let any render child exit before the DB closes.
    await orchestrator.stop();
    db.close();
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof GitHubApiError) {
      return reply
        .code(error.httpStatus)
        .send(errorBody(error.code, error.message, error.details));
    }
    if (error instanceof WorkspaceImportError) {
      return reply.code(400).send(errorBody('invalid_workspace', error.message));
    }
    if (error instanceof PRDiscoveryError) {
      return reply.code(error.httpStatus).send(errorBody(error.code, error.message));
    }
    if (error instanceof OrchestrationHttpError) {
      return reply
        .code(error.httpStatus)
        .send(errorBody(error.code, error.message, error.details));
    }
    if (error instanceof ZodError) {
      return reply
        .code(400)
        .send(errorBody('invalid_workspace', '工作区数据未通过 Schema 校验。', error.issues));
    }
    request.log.error(error);
    return reply.code(500).send(errorBody('internal_error', '服务器处理请求时发生错误。'));
  });

  const speechHealth = orchestrator.speechHealth();
  app.get('/v1/health', async () => ({
    ok: true,
    service: 'asvs-api',
    storage: 'sqlite',
    schemaVersion: STUDIO_SNAPSHOT_VERSION,
    githubConfigured: github.isConfigured(),
    orchestrationReady: true,
    // `configured: false` is the fail-closed signal the UI uses to tell the
    // reviewer narration is unavailable — never to fake it.
    tts: speechHealth,
    // The capture allowlist is public information (docs/08 §3): the UI shows
    // the exact origins a capture may target. No credentials, no paths.
    capture: orchestrator.captureHealth(),
    // 5D: whether independent QA can actually run. `ocrConfigured: false`
    // means image privacy scanning is fail-closed, not silently skipped.
    qa: orchestrator.qaHealth(),
    // 5E: `configured: false` means /director/* answers 503 and the UI falls
    // back to the rules draft, labelled as such. Never a fake "AI" badge.
    director: director
      ? director.health()
      : {
          configured: false,
          provider: 'unconfigured',
          model: 'none',
          synthetic: false,
          jsonMode: directorConfig.model.jsonMode,
          // Prompt versions are static registry data, not runtime state: an
          // unconfigured deployment still knows which prompt bytes it would
          // send, and the UI shows them in the generation panel.
          promptVersions: promptVersions(),
          policyVersion: 'director-v1',
          budget: {
            perRequestUsd: directorConfig.maxCostUsdPerRequest,
            dailyUsd: directorConfig.dailyBudgetUsd,
            budgetEnforced: false,
          },
        },
  }));

  registerGitHubRoutes(app, github);
  registerKnowledgeRoutes(app, knowledgeIndexer);
  registerPRDiscoveryRoutes(app, prDiscovery);
  registerOrchestrationRoutes(app, orchestrator);
  // Registered even when `director` is null: an unconfigured deployment must
  // answer 503 `director_not_configured`, not 404 (docs/17 §9).
  registerDirectorRoutes(app, director);

  app.get<{ Params: { id: string } }>('/v1/workspaces/:id', async (request, reply) => {
    const id = parseWorkspaceId(request.params.id);
    if (!id) return reply.code(400).send(errorBody('invalid_workspace_id', '工作区 ID 无效。'));

    const record = store.get(id);
    if (!record) {
      return reply.code(404).send(errorBody('not_found', `工作区 ${id} 不存在。`));
    }
    return record;
  });

  app.put<{ Params: { id: string } }>('/v1/workspaces/:id', async (request, reply) => {
    const id = parseWorkspaceId(request.params.id);
    if (!id) return reply.code(400).send(errorBody('invalid_workspace_id', '工作区 ID 无效。'));

    const body = workspacePutRequestSchema.safeParse(request.body);
    if (!body.success) {
      return reply
        .code(400)
        .send(errorBody('invalid_request', '请求体必须包含 workspace 与 baseRevision。', body.error.issues));
    }

    const normalized = normalizeWorkspacePayload({
      // An omitted version means "current client", not legacy data: only an
      // explicit lower number should trigger the migration chain.
      schemaVersion: body.data.schemaVersion ?? STUDIO_SNAPSHOT_VERSION,
      workspace: body.data.workspace,
    });
    const result = store.put(id, {
      workspace: normalized.workspace,
      baseRevision: body.data.baseRevision,
    });

    if (!result.ok) {
      return reply.code(409).send({
        ...errorBody(
          'revision_conflict',
          '工作区已被其他客户端修改；请拉取最新版本后重试。',
        ),
        current: result.conflict,
      });
    }

    return result.record;
  });

  app.get<{ Params: { id: string } }>('/v1/workspaces/:id/export', async (request, reply) => {
    const id = parseWorkspaceId(request.params.id);
    if (!id) return reply.code(400).send(errorBody('invalid_workspace_id', '工作区 ID 无效。'));

    const record = store.get(id);
    if (!record) {
      return reply.code(404).send(errorBody('not_found', `工作区 ${id} 不存在。`));
    }

    const exportedAt = new Date().toISOString();
    reply.header('content-type', 'application/json; charset=utf-8');
    reply.header(
      'content-disposition',
      `attachment; filename="${workspaceExportFileName(exportedAt)}"`,
    );
    return buildWorkspaceExport(record.workspace, exportedAt);
  });

  app.get<{ Params: { id: string } }>(
    '/v1/workspaces/:id/production-runs',
    async (request, reply) => {
      const id = parseWorkspaceId(request.params.id);
      if (!id) return reply.code(400).send(errorBody('invalid_workspace_id', '工作区 ID 无效。'));

      if (!store.get(id)) {
        return reply.code(404).send(errorBody('not_found', `工作区 ${id} 不存在。`));
      }
      return { runs: store.listRuns(id) };
    },
  );

  app.get<{ Params: { id: string; runId: string } }>(
    '/v1/workspaces/:id/production-runs/:runId',
    async (request, reply) => {
      const id = parseWorkspaceId(request.params.id);
      if (!id) return reply.code(400).send(errorBody('invalid_workspace_id', '工作区 ID 无效。'));

      const run = store.getRun(id, request.params.runId);
      if (!run) {
        return reply.code(404).send(errorBody('not_found', `生产运行 ${request.params.runId} 不存在。`));
      }
      return run;
    },
  );

  await orchestrator.start();

  return {
    app,
    db,
    store,
    knowledgeStore,
    knowledgeIndexer,
    prDiscoveryStore,
    prDiscovery,
    orchestrationStore,
    orchestration: orchestrator,
    orchestrator,
    exportStore,
    qaReportStore,
    speech,
    speechHealth,
    directorGenerationStore,
    director,
  };
}

/**
 * Builds the speech stack from environment config. `unconfigured` yields a
 * service whose `isConfigured()` is false, so narration requests fail closed
 * (503) instead of silently rendering silence.
 */
function createDefaultSpeechService(
  db: DatabaseSync,
  artifactDir: string,
  config?: SpeechRuntimeConfig,
): SpeechService {
  const resolved = config ?? loadSpeechConfig(process.env);
  return new SpeechService({
    port: createSpeechPort(resolved),
    cache: new SpeechCacheStore(db),
    audioRoot: speechAudioRoot(artifactDir),
  } satisfies SpeechServiceOptions);
}

/** Convenience for the entrypoint: build and return only the server. */
export async function createApp(options: BuildAppOptions): Promise<FastifyInstance> {
  return (await buildApp(options)).app;
}
