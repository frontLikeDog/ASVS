import { type DirectorCommandRequestV1, type DirectorCommandResponseV1, type DirectorCommandResultV1, type DirectorCommandDraftV1, type DirectorDraftV1, type DirectorFallbackReason, type DirectorGenerationSummaryV1, type DirectorHealthV1, type DirectorPlanRequestV1, type DirectorPlanResponseV1, type DirectorPolicyFindingV1 } from '@asvs/domain/director';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { stableStringify, type StudioSnapshot } from '@asvs/domain';
import {
  DIRECTOR_POLICY_VERSION,
  directorCommandDraftV1Schema,
  directorDraftV1Schema,
  type DirectorAttemptV1,
} from '@asvs/domain/director';
import {
  ModelProviderError,
  ModelProviderErrorWithRetries,
  type ModelGenerateRequest,
  type ModelPort,
} from '@asvs/ports';
import type { DirectorGenerationRecord, DirectorGenerationStore } from '../db/director-generation-store';
import { generationSummary } from '../db/director-generation-store';
import type { SqliteWorkspaceStore } from '../db/workspace-store';
import { computeCost, estimateRequestCostMicroUsd, evaluateBudget, pricesConfigured } from './budget';
import { compileCommand, compilePlan } from './compile';
import { buildFacts, type FactsEnvelope } from './facts';
import { zodErrors, parseModelJson, type ValidationError } from './parse';
import { commandPolicyContext, evaluateCommandDraft, evaluatePlanDraft } from './policy';
import {
  DIRECTOR_COMMAND_JSON_SCHEMA,
  DIRECTOR_JSON_SCHEMA_NAMES,
  DIRECTOR_PLAN_JSON_SCHEMA,
  DIRECTOR_REPAIR_JSON_SCHEMA,
} from './prompts/json-schema';
import {
  buildEnvelopePrompt,
  detectPromptLeak,
  getPrompt,
  promptVersions,
  type DirectorPromptId,
} from './prompts/registry';
import { scanDraftForSecrets, scanModelOutput } from './sanitize';
import type { DirectorRuntimeConfig } from './types';

/**
 * The 5E director state machine (docs/17 §6).
 *
 *   precheck → generate → parse → validate → policy → compile → audit
 *                  ↑           │        │        │
 *                  └─ repair ──┴────────┴────────┘  (≤ maxRepairs)
 *
 * Invariants this class enforces, regardless of what the model does:
 *  - a transport retry is not a repair (separate budgets, separate audit);
 *  - a business failure is `fallback_required` with an audit row, HTTP 200;
 *  - any unexpected throw is caught, audited as `failed`, and never escapes;
 *  - a request with the same idempotency key never calls the provider twice;
 *  - nothing is delivered unless it passed the full second validation.
 */

export class DirectorHttpError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'DirectorHttpError';
  }
}

export interface DirectorServiceOptions {
  config: DirectorRuntimeConfig;
  model: ModelPort;
  workspaces: SqliteWorkspaceStore;
  generations: DirectorGenerationStore;
  now?: () => Date;
  /** Deterministic id derivation for verify/E2E; defaults to random hex. */
  idFactory?: (kind: 'dgen' | 'vid' | 'scene', seed: string) => string;
}

interface AttemptRecord {
  attempt: DirectorAttemptV1;
  usage?: { inputTokens: number; outputTokens: number };
  synthetic: boolean;
}

type DraftOutcome<T> =
  | { ok: true; draft: T; finishReason: string; warnings: DirectorPolicyFindingV1[] }
  | { ok: false; reason: DirectorFallbackReason; errors: ValidationError[]; rawOutput: string };

export interface DirectorRequestContext {
  workspaceId: string;
  workspaceRevision: number;
  snapshot: StudioSnapshot;
  idempotencyKey: string;
  signal?: AbortSignal;
}

/** Very small per-workspace concurrency gate (docs/17 §6.3 · 429). */
class ConcurrencyGate {
  private readonly active = new Map<string, number>();
  constructor(private readonly limit: number) {}

  tryEnter(workspaceId: string): boolean {
    const current = this.active.get(workspaceId) ?? 0;
    if (current >= this.limit) return false;
    this.active.set(workspaceId, current + 1);
    return true;
  }

  leave(workspaceId: string): void {
    const current = this.active.get(workspaceId) ?? 0;
    if (current <= 1) this.active.delete(workspaceId);
    else this.active.set(workspaceId, current - 1);
  }
}

export class DirectorService {
  private readonly config: DirectorRuntimeConfig;
  private readonly model: ModelPort;
  private readonly workspaces: SqliteWorkspaceStore;
  private readonly generations: DirectorGenerationStore;
  private readonly now: () => Date;
  private readonly idFactory: (kind: 'dgen' | 'vid' | 'scene', seed: string) => string;
  private readonly gate: ConcurrencyGate;

  constructor(options: DirectorServiceOptions) {
    this.config = options.config;
    this.model = options.model;
    this.workspaces = options.workspaces;
    this.generations = options.generations;
    this.now = options.now ?? (() => new Date());
    this.idFactory =
      options.idFactory ??
      ((kind) => `${kind}_${randomBytes(8).toString('hex').slice(0, 12)}`);
    this.gate = new ConcurrencyGate(options.config.maxConcurrent);
  }

  // ── Health ────────────────────────────────────────────────────────────

  health(workspaceId?: string): DirectorHealthV1 {
    const modelHealth = this.model.health();
    const enforced = pricesConfigured(this.config);
    const spent = workspaceId
      ? this.generations.sumCostSince(workspaceId, startOfToday(this.now()))
      : undefined;
    return {
      configured: modelHealth.configured,
      provider: modelHealth.provider,
      model: modelHealth.model,
      synthetic: modelHealth.synthetic,
      jsonMode: modelHealth.jsonMode,
      promptVersions: promptVersions(),
      policyVersion: DIRECTOR_POLICY_VERSION,
      budget: {
        perRequestUsd: this.config.maxCostUsdPerRequest,
        dailyUsd: this.config.dailyBudgetUsd,
        ...(spent !== undefined ? { spentTodayUsd: spent / 1_000_000 } : {}),
        budgetEnforced: enforced,
      },
    };
  }

  // ── Plans ─────────────────────────────────────────────────────────────

  async createPlan(
    workspaceId: string,
    request: DirectorPlanRequestV1,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<DirectorPlanResponseV1> {
    const replay = this.replay<DirectorPlanResponseV1>(workspaceId, idempotencyKey);
    if (replay) return replay;
    this.assertConfigured();
    if (!this.gate.tryEnter(workspaceId)) {
      throw new DirectorHttpError(429, 'director_busy', '该工作区已有 AI 导演任务在执行，请稍后重试。');
    }
    try {
      const record = this.workspaces.get(workspaceId);
      if (!record) {
        throw new DirectorHttpError(404, 'workspace_not_found', `工作区 ${workspaceId} 不存在。`);
      }
      if (record.revision !== request.baseRevision) {
        throw new DirectorHttpError(409, 'workspace_revision_mismatch', '工作区已在服务器上更新，请先同步后重试。', {
          currentRevision: record.revision,
        });
      }
      const snapshot = record.workspace;
      const project = snapshot.projects.find((item) => item.id === request.projectId);
      if (!project) {
        throw new DirectorHttpError(404, 'project_not_found', `项目 ${request.projectId} 不存在。`);
      }
      const projectFeatures = snapshot.features.filter(
        (feature) => feature.projectId === project.id,
      );
      const selected = request.brief.featureIds
        .map((featureId) => projectFeatures.find((feature) => feature.id === featureId))
        .filter((feature): feature is (typeof projectFeatures)[number] => Boolean(feature));
      if (selected.length === 0) {
        // The rules path raises the same message; the UI already shows it.
        throw new DirectorHttpError(422, 'no_eligible_features', '至少选择一个功能才能生成视频策划。');
      }

      const facts = buildFacts({
        task: 'plan',
        project,
        brief: request.brief,
        features: projectFeatures,
        claims: snapshot.claims.filter((claim) => claim.projectId === project.id),
        assets: snapshot.assets.filter((asset) => asset.projectId === project.id),
      });
      const ctx: DirectorRequestContext = {
        workspaceId,
        workspaceRevision: record.revision,
        snapshot,
        idempotencyKey,
        ...(signal ? { signal } : {}),
      };

      const generated = await this.generateDraft<DirectorDraftV1>({
        kind: 'plan',
        promptId: 'director.plan',
        schema: directorDraftV1Schema,
        jsonSchema: DIRECTOR_PLAN_JSON_SCHEMA,
        schemaName: DIRECTOR_JSON_SCHEMA_NAMES.plan,
        envelope: facts.envelope,
        facts,
        context: ctx,
        evaluate: (draft) =>
          evaluatePlanDraft(draft, {
            brief: request.brief,
            features: selected,
            claims: snapshot.claims.filter((claim) => claim.projectId === project.id),
          }),
      });

      if (!generated.ok) {
        return this.recordFallback<DirectorPlanResponseV1>({
          ctx,
          kind: 'plan',
          projectId: project.id,
          fallbackReason: generated.reason,
          attempts: generated.attempts,
          facts,
          findings: generated.findings,
          startedAtMs: generated.startedAtMs,
        });
      }

      const compiled = compilePlan({
        draft: generated.draft,
        project,
        brief: request.brief,
        mode: request.mode,
        videoTitle: request.videoTitle,
        features: projectFeatures,
        claims: snapshot.claims.filter((claim) => claim.projectId === project.id),
        assets: snapshot.assets,
        autoFixed: generated.autoFixed,
        warnings: generated.warnings,
        now: this.now().toISOString(),
        idFactory: this.deriveIds(idempotencyKey),
      });
      if (!compiled.ok || compiled.kind !== 'plan') {
        return this.recordFallback<DirectorPlanResponseV1>({
          ctx,
          kind: 'plan',
          projectId: project.id,
          fallbackReason: 'compile_failed',
          attempts: generated.attempts,
          facts,
          findings: [...generated.findings, ...(compiled.ok ? [] : compiled.findings)],
          startedAtMs: generated.startedAtMs,
        });
      }

      const response: DirectorPlanResponseV1 = {
        generation: {
          ...(await this.persistSuccess({
            ctx,
            kind: 'plan',
            projectId: project.id,
            videoId: compiled.plan.video.id,
            attempts: generated.attempts,
            facts,
            findings: compiled.plan.findings,
            draft: generated.draft,
            result: compiled.plan.video,
            startedAtMs: generated.startedAtMs,
            repaired: generated.repaired,
            costSynthetic: false,
          })),
        },
        video: compiled.plan.video,
      };
      return response;
    } finally {
      this.gate.leave(workspaceId);
    }
  }

  // ── Commands ──────────────────────────────────────────────────────────

  async sendCommand(
    workspaceId: string,
    request: DirectorCommandRequestV1,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<DirectorCommandResponseV1> {
    const replay = this.replay<DirectorCommandResponseV1>(workspaceId, idempotencyKey);
    if (replay) return replay;
    this.assertConfigured();
    if (!this.gate.tryEnter(workspaceId)) {
      throw new DirectorHttpError(429, 'director_busy', '该工作区已有 AI 导演任务在执行，请稍后重试。');
    }
    try {
      const record = this.workspaces.get(workspaceId);
      if (!record) {
        throw new DirectorHttpError(404, 'workspace_not_found', `工作区 ${workspaceId} 不存在。`);
      }
      if (record.revision !== request.baseRevision) {
        throw new DirectorHttpError(409, 'workspace_revision_mismatch', '工作区已在服务器上更新，请先同步后重试。', {
          currentRevision: record.revision,
        });
      }
      const snapshot = record.workspace;
      const video = snapshot.videos.find((item) => item.id === request.videoId);
      if (!video) {
        throw new DirectorHttpError(404, 'video_not_found', `视频 ${request.videoId} 不存在。`);
      }
      const project = snapshot.projects.find((item) => item.id === video.projectId);
      if (!project) {
        throw new DirectorHttpError(404, 'project_not_found', `项目 ${video.projectId} 不存在。`);
      }
      const projectFeatures = snapshot.features.filter(
        (feature) => feature.projectId === project.id,
      );
      const projectClaims = snapshot.claims.filter((claim) => claim.projectId === project.id);

      const facts = buildFacts({
        task: 'command',
        project,
        video,
        features: projectFeatures,
        claims: projectClaims,
        assets: snapshot.assets,
        command: request.command,
        ...(request.focusSceneId ? { focusSceneId: request.focusSceneId } : {}),
      });
      const ctx: DirectorRequestContext = {
        workspaceId,
        workspaceRevision: record.revision,
        snapshot,
        idempotencyKey,
        ...(signal ? { signal } : {}),
      };

      const generated = await this.generateDraft<DirectorCommandDraftV1>({
        kind: 'command',
        promptId: 'director.command',
        schema: directorCommandDraftV1Schema,
        jsonSchema: DIRECTOR_COMMAND_JSON_SCHEMA,
        schemaName: DIRECTOR_JSON_SCHEMA_NAMES.command,
        envelope: facts.envelope,
        facts,
        context: ctx,
        evaluate: (draft) =>
          evaluateCommandDraft(
            draft,
            commandPolicyContext(
              video.brief,
              projectFeatures,
              projectClaims,
              video.scenes.map((scene) => scene.id),
            ),
          ),
      });

      if (!generated.ok) {
        return this.recordFallback<DirectorCommandResponseV1>({
          ctx,
          kind: 'command',
          projectId: project.id,
          videoId: video.id,
          fallbackReason: generated.reason,
          attempts: generated.attempts,
          facts,
          findings: generated.findings,
          startedAtMs: generated.startedAtMs,
        });
      }

      // `question` / `refuse` are answered, never compiled: nothing is written.
      if (generated.draft.intent === 'question' || generated.draft.intent === 'refuse') {
        const result: DirectorCommandResultV1 = {
          intent: generated.draft.intent,
          reply: generated.draft.reply,
          changes: [],
          video,
        };
        const summary = await this.persistSuccess({
          ctx,
          kind: 'command',
          projectId: project.id,
          videoId: video.id,
          attempts: generated.attempts,
          facts,
          findings: generated.findings,
          draft: generated.draft,
          result,
          startedAtMs: generated.startedAtMs,
          repaired: generated.repaired,
        });
        return { generation: summary, result };
      }

      const compiled = compileCommand({
        draft: generated.draft,
        original: video,
        project,
        features: projectFeatures,
        claims: projectClaims,
        assets: snapshot.assets,
        autoFixed: generated.autoFixed,
        warnings: generated.warnings,
        now: this.now().toISOString(),
        idFactory: this.deriveIds(idempotencyKey),
      });
      if (!compiled.ok || compiled.kind !== 'command') {
        return this.recordFallback<DirectorCommandResponseV1>({
          ctx,
          kind: 'command',
          projectId: project.id,
          videoId: video.id,
          fallbackReason: 'compile_failed',
          attempts: generated.attempts,
          facts,
          findings: [...generated.findings, ...(compiled.ok ? [] : compiled.findings)],
          startedAtMs: generated.startedAtMs,
        });
      }

      const result: DirectorCommandResultV1 = {
        intent: generated.draft.intent,
        reply: generated.draft.reply,
        changes: compiled.command.changes,
        video: compiled.command.video,
      };
      const summary = await this.persistSuccess({
        ctx,
        kind: 'command',
        projectId: project.id,
        videoId: video.id,
        attempts: generated.attempts,
        facts,
        findings: compiled.command.findings,
        draft: generated.draft,
        result,
        startedAtMs: generated.startedAtMs,
        repaired: generated.repaired,
      });
      return { generation: summary, result };
    } finally {
      this.gate.leave(workspaceId);
    }
  }

  listGenerations(workspaceId: string, videoId: string): DirectorGenerationSummaryV1[] {
    return this.generations
      .listByVideo(workspaceId, videoId, 50)
      .map((record) => generationSummary(record));
  }

  // ── Generation loop ───────────────────────────────────────────────────

  private async generateDraft<T>(input: {
    kind: 'plan' | 'command';
    promptId: DirectorPromptId;
    schema: z.ZodType<T>;
    jsonSchema: Record<string, unknown>;
    schemaName: string;
    envelope: FactsEnvelope;
    facts: ReturnType<typeof buildFacts>;
    context: DirectorRequestContext;
    evaluate: (draft: T) => ReturnType<typeof evaluatePlanDraft>;
  }): Promise<
    | {
        ok: true;
        draft: T;
        attempts: AttemptRecord[];
        autoFixed: DirectorPolicyFindingV1[];
        warnings: DirectorPolicyFindingV1[];
        findings: DirectorPolicyFindingV1[];
        repaired: boolean;
        startedAtMs: number;
      }
    | {
        ok: false;
        reason: DirectorFallbackReason;
        attempts: AttemptRecord[];
        findings: DirectorPolicyFindingV1[];
        startedAtMs: number;
      }
  > {
    const startedAtMs = this.now().getTime();
    const attempts: AttemptRecord[] = [];
    const findings: DirectorPolicyFindingV1[] = [];
    /**
     * Findings are per-attempt; the audit row should read like a diagnosis, not
     * like three copies of the same complaint. Blockers are recorded too —
     * without them the row says "policy_violation" but not which rule.
     */
    const recordFindings = (...items: DirectorPolicyFindingV1[]): void => {
      for (const item of items) {
        const duplicate = findings.some(
          (existing) =>
            existing.ruleId === item.ruleId &&
            existing.sceneRef === item.sceneRef &&
            existing.claimId === item.claimId,
        );
        if (!duplicate) findings.push(item);
      }
    };

    // ── Precheck: fail closed before spending anything ─────────────────
    if (!this.model.isConfigured()) {
      return { ok: false, reason: 'director_not_configured', attempts, findings, startedAtMs };
    }
    const estimate = estimateRequestCostMicroUsd({
      envelopeChars: JSON.stringify(input.envelope).length,
      maxRepairs: this.config.maxRepairs,
      config: this.config,
    });
    const spentToday = this.generations.sumCostSince(
      input.context.workspaceId,
      startOfToday(this.now()),
    );
    const budget = evaluateBudget({
      estimateMicroUsd: estimate,
      spentTodayMicroUsd: spentToday,
      config: this.config,
    });
    if (!budget.allowed) {
      return { ok: false, reason: 'budget_exceeded', attempts, findings, startedAtMs };
    }

    let previousOutput: string | undefined;
    const sentSystems: string[] = [];
    let errors: ValidationError[] = [];
    const maxRepairs = this.config.maxRepairs;
    let lastReason: DirectorFallbackReason = 'invalid_output';

    for (let attempt = 1; attempt <= maxRepairs + 1; attempt += 1) {
      const isRepair = attempt > 1;
      const promptId: DirectorPromptId = isRepair ? 'director.repair' : input.promptId;
      const resolved = getPrompt(promptId);
      const envelopeForPrompt = isRepair
        ? {
            ...input.envelope,
            ...(previousOutput !== undefined ? { previousOutput } : {}),
          }
        : input.envelope;
      const prompt = buildEnvelopePrompt({
        prompt: resolved.prompt,
        envelope: envelopeForPrompt,
        taskLine:
          input.kind === 'plan'
            ? `Target duration: ${input.envelope.brief.durationSec} seconds.`
            : `Apply the user command exactly.`,
        ...(isRepair && previousOutput !== undefined ? { previousOutput } : {}),
        ...(isRepair ? { errors } : {}),
      });

      const request: ModelGenerateRequest = {
        promptId: resolved.prompt.id,
        promptVersion: resolved.prompt.version,
        messages: prompt.messages,
        responseFormat:
          this.config.model.jsonMode === 'none'
            ? { type: 'text' }
            : {
                type: 'json_schema',
                name: input.schemaName,
                schema: isRepair ? DIRECTOR_REPAIR_JSON_SCHEMA : input.jsonSchema,
                strict: true,
              },
        temperature: this.config.model.temperature,
        maxOutputTokens: this.config.model.maxOutputTokens,
        idempotencyKey: `${input.context.idempotencyKey}:${attempt}`,
      };

      const callStarted = this.now().getTime();
      let result;
      try {
        result = await this.model.generate(request, input.context.signal);
      } catch (error) {
        const providerError =
          error instanceof ModelProviderError ? error : undefined;
        const retries =
          (providerError as ModelProviderErrorWithRetries | undefined)?.transportRetries ?? 0;
        const code = providerError?.code ?? 'provider_error';
        attempts.push({
          attempt: {
            attempt,
            kind: isRepair ? 'repair' : 'generate',
            errorCode: code,
            latencyMs: Math.max(0, this.now().getTime() - callStarted),
            transportRetries: retries,
          },
          synthetic: false,
        });
        return {
          ok: false,
          reason: mapProviderFallback(code),
          attempts,
          findings,
          startedAtMs,
        };
      }

      const attemptRecord: AttemptRecord = {
        attempt: {
          attempt,
          kind: isRepair ? 'repair' : 'generate',
          finishReason: result.finishReason,
          latencyMs: result.latencyMs,
          ...(result.usage
            ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens }
            : {}),
          ...(result.requestId ? { requestId: result.requestId } : {}),
          transportRetries: result.transportRetries,
        },
        ...(result.usage ? { usage: result.usage } : {}),
        synthetic: result.synthetic,
      };
      attempts.push(attemptRecord);
      /**
       * A validation failure leaves no trace otherwise: `reason` is the last
       * one only, and docs/17 §11.3 #4 wants an error code *and path* on the
       * audit row. Recording it on the attempt that failed keeps every round
       * locatable, including the ones the repair fixed.
       */
      const noteFailure = (code: string, paths: string[] = []): void => {
        attemptRecord.attempt.errorCode = code.slice(0, 80);
        const unique = [...new Set(paths.filter((item) => item.length > 0))].slice(0, 20);
        if (unique.length > 0) attemptRecord.attempt.errorPaths = unique.map((p) => p.slice(0, 160));
      };

      // ── Output-side safety, in order of severity ────────────────────
      // Compare against every system prompt this request has sent, not just the
      // current one: a repair round must not launder an echo of the plan prompt
      // just because the messages now name `director.repair`.
      const leak =
        detectPromptLeak(result.text, {
          nonce: prompt.nonce,
          canary: prompt.canary,
          system: prompt.messages[0]!.content,
        }) ||
        sentSystems.some((system) =>
          detectPromptLeak(result.text, { nonce: prompt.nonce, canary: prompt.canary, system }),
        );
      sentSystems.push(prompt.messages[0]!.content);
      if (leak) {
        recordFindings(
          blockFinding('director.prompt_leak', '模型输出了系统提示词或随机标记，本次生成作废。'),
        );
        previousOutput = result.text;
        errors = [{ path: '(root)', code: 'prompt_leak', message: '输出泄露了系统提示词，必须重写。' }];
        noteFailure('prompt_leak');
        lastReason = 'policy_violation';
        continue;
      }
      const secret = scanModelOutput(result.text);
      if (secret.hits > 0) {
        recordFindings(
          blockFinding(
            'director.secret_in_output',
            `模型输出疑似包含敏感信息（${secret.ruleIds.join('、')}），已拒绝交付。`,
          ),
        );
        previousOutput = result.text;
        errors = [
          { path: '(root)', code: 'secret_in_output', message: '输出包含敏感信息，必须重写。' },
        ];
        noteFailure('secret_in_output');
        lastReason = 'policy_violation';
        continue;
      }

      if (result.finishReason === 'length') {
        previousOutput = result.text;
        errors = [
          {
            path: '(root)',
            code: 'truncated',
            message: '输出被截断：减少镜头数并缩短旁白与字幕，重新输出完整 JSON。',
          },
        ];
        noteFailure('truncated');
        lastReason = 'invalid_output';
        continue;
      }
      if (result.finishReason === 'content_filter') {
        return {
          ok: false,
          reason: 'provider_unavailable',
          attempts,
          findings,
          startedAtMs,
        };
      }

      const parsed = parseModelJson(result.text);
      if (!parsed.ok) {
        previousOutput = result.text;
        errors = [{ path: '(root)', code: parsed.code, message: parsed.message }];
        noteFailure(parsed.code);
        lastReason = 'invalid_output';
        continue;
      }
      if (parsed.wrapped) {
        recordFindings(warningFinding('director.json_wrapped', '模型输出包含 JSON 之外的文本，已提取对象。'));
      }

      const validated = input.schema.safeParse(parsed.json);
      if (!validated.success) {
        previousOutput = result.text;
        const extraKeys = validated.error.issues.some((issue) => issue.code === 'unrecognized_keys');
        if (extraKeys) {
          recordFindings(
            blockFinding('director.schema_extra_field', '模型输出包含 Schema 之外的字段，已拒绝。'),
          );
        }
        errors = zodErrors(validated.error);
        // The rule id, not Zod's code: the audit row is read by the same
        // operator who reads `findings`, so both use one vocabulary.
        noteFailure(
          extraKeys ? 'director.schema_extra_field' : (errors[0]?.code ?? 'schema_invalid'),
          errors.map((error) => error.path),
        );
        lastReason = extraKeys ? 'policy_violation' : 'invalid_output';
        continue;
      }

      // ── Policy: blockers go back for repair; auto-fixes are recorded ──
      const policy = input.evaluate(validated.data);
      recordFindings(...policy.autoFixed, ...policy.warnings, ...policy.blockers);
      if (policy.blocked) {
        previousOutput = result.text;
        errors = policy.blockers.map((finding) => ({
          path: finding.sceneRef ?? '(root)',
          code: finding.ruleId,
          message: finding.message,
        }));
        noteFailure(
          policy.blockers[0]?.ruleId ?? 'policy_violation',
          policy.blockers.map((finding) => finding.sceneRef ?? '(root)'),
        );
        lastReason = 'policy_violation';
        continue;
      }

      // Scan the structured draft itself: a secret embedded in a field would
      // otherwise reach SQLite via `draft_json`.
      const draftScan = scanDraftForSecrets(validated.data);
      if (draftScan.hits > 0) {
        recordFindings(
          blockFinding('director.secret_in_output', '草稿字段包含疑似敏感信息，已拒绝交付。'),
        );
        previousOutput = result.text;
        errors = [
          { path: draftScan.paths[0] ?? '(root)', code: 'secret_in_output', message: '请移除敏感信息。' },
        ];
        noteFailure('secret_in_output', draftScan.paths);
        lastReason = 'policy_violation';
        continue;
      }

      return {
        ok: true,
        draft: validated.data,
        attempts,
        autoFixed: policy.autoFixed,
        warnings: policy.warnings,
        findings,
        repaired: attempt > 1,
        startedAtMs,
      };
    }

    return { ok: false, reason: lastReason, attempts, findings, startedAtMs };
  }

  // ── Persistence ───────────────────────────────────────────────────────

  private replay<T>(workspaceId: string, idempotencyKey: string): T | null {
    const existing = this.generations.getByIdempotencyKey(workspaceId, idempotencyKey);
    if (!existing?.resultJson) return null;
    try {
      return JSON.parse(existing.resultJson) as T;
    } catch {
      return null;
    }
  }

  /**
   * docs/17 §9: an unconfigured deployment answers 503 rather than recording a
   * `fallback_required` generation. The 503 is the contract the browser keys
   * off to show 「AI 导演未配置」 and use the rules draft; a 200 with a fallback
   * summary would be indistinguishable from a real provider failure.
   */
  private assertConfigured(): void {
    if (!this.model.isConfigured()) {
      throw new DirectorHttpError(
        503,
        'director_not_configured',
        'AI 导演未配置，请使用规则草案或配置 ASVS_DIRECTOR_MODEL。',
      );
    }
  }

  private deriveIds(
    idempotencyKey: string,
  ): (kind: 'vid' | 'scene', seed: string) => string {
    return (kind, seed) => {
      // Deterministic from the idempotency key so a replay returns the same
      // video, while unrelated requests (which carry their own key) differ.
      const digest = createHash('sha256').update(`${idempotencyKey}:${seed}`).digest('hex');
      return `${kind}_${digest.slice(0, 12)}`;
    };
  }

  private async persistSuccess(input: {
    ctx: DirectorRequestContext;
    kind: 'plan' | 'command';
    projectId: string;
    videoId?: string;
    attempts: AttemptRecord[];
    facts: ReturnType<typeof buildFacts>;
    findings: DirectorPolicyFindingV1[];
    draft: DirectorDraftV1 | DirectorCommandDraftV1;
    result: unknown;
    startedAtMs: number;
    repaired: boolean;
    costSynthetic?: boolean;
  }): Promise<DirectorGenerationSummaryV1> {
    const resolved = getPrompt(input.kind === 'plan' ? 'director.plan' : 'director.command');
    const id = this.idFactory('dgen', input.ctx.idempotencyKey);
    const createdAt = this.now().toISOString();
    const cost = computeCost(
      input.attempts.map((attempt) => ({
        ...(attempt.usage ? { usage: attempt.usage } : {}),
        synthetic: attempt.synthetic,
      })),
      this.config,
    );
    const outputHash = createHash('sha256')
      .update(stableStringify(input.result), 'utf8')
      .digest('hex');
    const record: DirectorGenerationRecord = {
      id,
      workspaceId: input.ctx.workspaceId,
      projectId: input.projectId,
      ...(input.videoId ? { videoId: input.videoId } : {}),
      kind: input.kind,
      status: input.repaired ? 'repaired' : 'succeeded',
      idempotencyKey: input.ctx.idempotencyKey,
      provider: this.lastProvider(input.attempts),
      model: this.model.health().model,
      synthetic: this.model.health().synthetic,
      promptId: resolved.prompt.id,
      promptVersion: resolved.prompt.version,
      promptSha256: resolved.sha256,
      policyVersion: DIRECTOR_POLICY_VERSION,
      workspaceRevision: input.ctx.workspaceRevision,
      inputDigest: createHash('sha256').update(input.facts.digest, 'utf8').digest('hex'),
      outputSha256: outputHash,
      attempts: input.attempts.length,
      repairCount: Math.max(0, input.attempts.length - 1),
      transportRetries: input.attempts.reduce(
        (sum, attempt) => sum + (attempt.attempt.transportRetries ?? 0),
        0,
      ),
      ...(cost.inputTokens !== undefined ? { inputTokens: cost.inputTokens } : {}),
      ...(cost.outputTokens !== undefined ? { outputTokens: cost.outputTokens } : {}),
      ...(cost.costMicroUsd !== undefined ? { costMicroUsd: cost.costMicroUsd } : {}),
      costStatus: cost.costStatus,
      latencyMs: Math.max(0, this.now().getTime() - input.startedAtMs),
      redactedSecretCount: input.facts.redactedCount,
      attemptsList: input.attempts.map((attempt) => attempt.attempt),
      findings: input.findings,
      draftJson: safeJson(input.draft),
      resultJson: safeJson(
        input.kind === 'plan'
          ? ({ generation: undefined, video: input.result } satisfies Record<string, unknown>)
          : { generation: undefined, result: input.result },
      ),
      createdAt,
    };
    // The generation fields are identical between the stored row and the
    // response, so the summary is derived once.
    const summary = generationSummary(record);
    // `result_json` must replay exactly the response, so write it with the
    // real summary now that it exists.
    record.resultJson = safeJson(
      input.kind === 'plan'
        ? { generation: summary, video: input.result }
        : { generation: summary, result: input.result },
    );
    this.generations.insert(record);
    return summary;
  }

  private lastProvider(attempts: AttemptRecord[]): string {
    const health = this.model.health();
    return attempts.length > 0 ? health.provider : health.provider;
  }

  private recordFallback<T>(input: {
    ctx: DirectorRequestContext;
    kind: 'plan' | 'command';
    projectId: string;
    videoId?: string;
    fallbackReason: DirectorFallbackReason;
    attempts: AttemptRecord[];
    facts: ReturnType<typeof buildFacts>;
    findings: DirectorPolicyFindingV1[];
    startedAtMs: number;
  }): T {
    const resolved = getPrompt(input.kind === 'plan' ? 'director.plan' : 'director.command');
    const id = this.idFactory('dgen', input.ctx.idempotencyKey);
    const createdAt = this.now().toISOString();
    const cost = computeCost(
      input.attempts.map((attempt) => ({
        ...(attempt.usage ? { usage: attempt.usage } : {}),
        synthetic: attempt.synthetic,
      })),
      this.config,
    );
    const record: DirectorGenerationRecord = {
      id,
      workspaceId: input.ctx.workspaceId,
      projectId: input.projectId,
      ...(input.videoId ? { videoId: input.videoId } : {}),
      kind: input.kind,
      status: 'fallback',
      fallbackReason: input.fallbackReason,
      idempotencyKey: input.ctx.idempotencyKey,
      provider: this.model.health().provider,
      model: this.model.health().model,
      synthetic: this.model.health().synthetic,
      promptId: resolved.prompt.id,
      promptVersion: resolved.prompt.version,
      promptSha256: resolved.sha256,
      policyVersion: DIRECTOR_POLICY_VERSION,
      workspaceRevision: input.ctx.workspaceRevision,
      inputDigest: createHash('sha256').update(input.facts.digest, 'utf8').digest('hex'),
      attempts: input.attempts.length,
      repairCount: Math.max(0, input.attempts.length - 1),
      transportRetries: input.attempts.reduce(
        (sum, attempt) => sum + (attempt.attempt.transportRetries ?? 0),
        0,
      ),
      ...(cost.inputTokens !== undefined ? { inputTokens: cost.inputTokens } : {}),
      ...(cost.outputTokens !== undefined ? { outputTokens: cost.outputTokens } : {}),
      ...(cost.costMicroUsd !== undefined ? { costMicroUsd: cost.costMicroUsd } : {}),
      costStatus: cost.costStatus,
      latencyMs: Math.max(0, this.now().getTime() - input.startedAtMs),
      redactedSecretCount: input.facts.redactedCount,
      attemptsList: input.attempts.map((attempt) => attempt.attempt),
      findings: input.findings,
      createdAt,
    };
    const summary = generationSummary(record);
    record.resultJson = safeJson({ generation: summary });
    this.generations.insert(record);
    return { generation: summary } as T;
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function safeJson(value: unknown): string {
  return JSON.stringify(value);
}

function startOfToday(now: Date): string {
  const copy = new Date(now.getTime());
  copy.setUTCHours(0, 0, 0, 0);
  return copy.toISOString();
}

function mapProviderFallback(code: string): DirectorFallbackReason {
  switch (code) {
    case 'not_configured':
      return 'director_not_configured';
    case 'auth_failed':
      return 'provider_auth_failed';
    case 'rate_limited':
    case 'timeout':
    case 'provider_error':
    case 'bad_request':
    case 'content_filtered':
      return 'provider_unavailable';
    default:
      return 'provider_unavailable';
  }
}

function blockFinding(ruleId: string, message: string): DirectorPolicyFindingV1 {
  return { ruleId, severity: 'blocker', message };
}

function warningFinding(ruleId: string, message: string): DirectorPolicyFindingV1 {
  return { ruleId, severity: 'warning', message };
}
