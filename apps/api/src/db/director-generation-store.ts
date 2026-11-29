import { directorAttemptV1Schema, directorGenerationSummaryV1Schema, directorPolicyFindingV1Schema, type DirectorAttemptV1, type DirectorGenerationSummaryV1 } from '@asvs/domain/director';
import type { DatabaseSync } from 'node:sqlite';

/**
 * Persistence for Step 5E director generations (docs/17 §8.1).
 *
 * Append-only: a retried request with the same idempotency key returns the
 * existing row instead of writing a second one, which is also what keeps the
 * provider from being billed twice.
 */

export type DirectorGenerationStatus = 'succeeded' | 'repaired' | 'fallback' | 'failed';

export interface DirectorGenerationRecord {
  id: string;
  workspaceId: string;
  projectId: string;
  videoId?: string;
  kind: 'plan' | 'command';
  status: DirectorGenerationStatus;
  fallbackReason?: string;
  idempotencyKey: string;
  provider: string;
  model: string;
  synthetic: boolean;
  promptId: string;
  promptVersion: string;
  promptSha256: string;
  policyVersion: string;
  workspaceRevision: number;
  inputDigest: string;
  outputSha256?: string;
  attempts: number;
  repairCount: number;
  transportRetries: number;
  inputTokens?: number;
  outputTokens?: number;
  costMicroUsd?: number;
  costStatus: 'metered' | 'unknown' | 'not_billed';
  latencyMs: number;
  redactedSecretCount: number;
  attemptsList: DirectorAttemptV1[];
  findings: DirectorGenerationSummaryV1['findings'];
  /** Scanned draft; present when the generation produced a usable draft. */
  draftJson?: string;
  /**
   * The compiled result (video / command result) for idempotent replay. Stored
   * as JSON because compiled ids are part of the response.
   */
  resultJson?: string;
  createdAt: string;
}

interface Row {
  id: string;
  workspace_id: string;
  project_id: string;
  video_id: string | null;
  kind: string;
  status: string;
  fallback_reason: string | null;
  idempotency_key: string;
  provider: string;
  model: string;
  synthetic: number;
  prompt_id: string;
  prompt_version: string;
  prompt_sha256: string;
  policy_version: string;
  workspace_revision: number;
  input_digest: string;
  output_sha256: string | null;
  attempts: number;
  repair_count: number;
  transport_retries: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_micro_usd: number | null;
  cost_status: string;
  latency_ms: number;
  redacted_secret_count: number;
  attempts_json: string;
  findings_json: string;
  draft_json: string | null;
  result_json: string | null;
  created_at: string;
}

function decode(row: Row): DirectorGenerationRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    ...(row.video_id ? { videoId: row.video_id } : {}),
    kind: row.kind === 'command' ? 'command' : 'plan',
    status: row.status as DirectorGenerationStatus,
    ...(row.fallback_reason ? { fallbackReason: row.fallback_reason } : {}),
    idempotencyKey: row.idempotency_key,
    provider: row.provider,
    model: row.model,
    synthetic: row.synthetic === 1,
    promptId: row.prompt_id,
    promptVersion: row.prompt_version,
    promptSha256: row.prompt_sha256,
    policyVersion: row.policy_version,
    workspaceRevision: row.workspace_revision,
    inputDigest: row.input_digest,
    ...(row.output_sha256 ? { outputSha256: row.output_sha256 } : {}),
    attempts: row.attempts,
    repairCount: row.repair_count,
    transportRetries: row.transport_retries,
    ...(row.input_tokens !== null ? { inputTokens: row.input_tokens } : {}),
    ...(row.output_tokens !== null ? { outputTokens: row.output_tokens } : {}),
    ...(row.cost_micro_usd !== null ? { costMicroUsd: row.cost_micro_usd } : {}),
    costStatus: row.cost_status as DirectorGenerationRecord['costStatus'],
    latencyMs: row.latency_ms,
    redactedSecretCount: row.redacted_secret_count,
    attemptsList: directorAttemptV1Schema.array().parse(JSON.parse(row.attempts_json) as unknown),
    findings: directorPolicyFindingV1Schema.array().parse(JSON.parse(row.findings_json) as unknown),
    ...(row.draft_json ? { draftJson: row.draft_json } : {}),
    ...(row.result_json ? { resultJson: row.result_json } : {}),
    createdAt: row.created_at,
  };
}

export function generationSummary(record: DirectorGenerationRecord): DirectorGenerationSummaryV1 {
  const outcome =
    record.status === 'succeeded'
      ? 'generated'
      : record.status === 'repaired'
        ? 'repaired'
        : 'fallback_required';
  return directorGenerationSummaryV1Schema.parse({
    id: record.id,
    kind: record.kind,
    outcome,
    provider: record.provider,
    model: record.model,
    synthetic: record.synthetic,
    promptId: record.promptId,
    promptVersion: record.promptVersion,
    policyVersion: record.policyVersion,
    attempts: record.attempts,
    repairCount: record.repairCount,
    ...(record.inputTokens !== undefined ? { inputTokens: record.inputTokens } : {}),
    ...(record.outputTokens !== undefined ? { outputTokens: record.outputTokens } : {}),
    ...(record.costMicroUsd !== undefined ? { costMicroUsd: record.costMicroUsd } : {}),
    costStatus: record.costStatus,
    latencyMs: record.latencyMs,
    findings: record.findings,
    openQuestions: openQuestionsOf(record),
    ...(record.fallbackReason
      ? { fallbackReason: record.fallbackReason as DirectorGenerationSummaryV1['fallbackReason'] }
      : {}),
    createdAt: record.createdAt,
    workspaceRevision: record.workspaceRevision,
    ...(record.videoId ? { videoId: record.videoId } : {}),
  });
}

function openQuestionsOf(record: DirectorGenerationRecord): string[] {
  if (!record.draftJson) return [];
  try {
    const parsed = JSON.parse(record.draftJson) as { openQuestions?: unknown };
    if (!Array.isArray(parsed.openQuestions)) return [];
    return parsed.openQuestions.filter((item): item is string => typeof item === 'string').slice(0, 5);
  } catch {
    return [];
  }
}

export class DirectorGenerationStore {
  constructor(private readonly db: DatabaseSync) {}

  insert(record: DirectorGenerationRecord): void {
    this.db
      .prepare(
        `INSERT INTO director_generations (
           id, workspace_id, project_id, video_id, kind, status, fallback_reason,
           idempotency_key, provider, model, synthetic, prompt_id, prompt_version,
           prompt_sha256, policy_version, workspace_revision, input_digest,
           output_sha256, attempts, repair_count, transport_retries, input_tokens,
           output_tokens, cost_micro_usd, cost_status, latency_ms,
           redacted_secret_count, attempts_json, findings_json, draft_json,
           result_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.workspaceId,
        record.projectId,
        record.videoId ?? null,
        record.kind,
        record.status,
        record.fallbackReason ?? null,
        record.idempotencyKey,
        record.provider,
        record.model,
        record.synthetic ? 1 : 0,
        record.promptId,
        record.promptVersion,
        record.promptSha256,
        record.policyVersion,
        record.workspaceRevision,
        record.inputDigest,
        record.outputSha256 ?? null,
        record.attempts,
        record.repairCount,
        record.transportRetries,
        record.inputTokens ?? null,
        record.outputTokens ?? null,
        record.costMicroUsd ?? null,
        record.costStatus,
        record.latencyMs,
        record.redactedSecretCount,
        JSON.stringify(record.attemptsList),
        JSON.stringify(record.findings),
        record.draftJson ?? null,
        record.resultJson ?? null,
        record.createdAt,
      );
  }

  getByIdempotencyKey(workspaceId: string, key: string): DirectorGenerationRecord | null {
    const row = this.db
      .prepare('SELECT * FROM director_generations WHERE workspace_id = ? AND idempotency_key = ?')
      .get(workspaceId, key) as unknown as Row | undefined;
    return row ? decode(row) : null;
  }

  getById(workspaceId: string, id: string): DirectorGenerationRecord | null {
    const row = this.db
      .prepare('SELECT * FROM director_generations WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, id) as unknown as Row | undefined;
    return row ? decode(row) : null;
  }

  /** Newest first; the `/generations` route caps this at 50. */
  listByVideo(workspaceId: string, videoId: string, limit = 50): DirectorGenerationRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM director_generations
          WHERE workspace_id = ? AND video_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?`,
      )
      .all(workspaceId, videoId, limit) as unknown as Row[];
    return rows.map(decode);
  }

  /** Sum of metered cost (micro-USD) since an ISO timestamp. */
  sumCostSince(workspaceId: string, isoStart: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(cost_micro_usd), 0) AS total
           FROM director_generations
          WHERE workspace_id = ? AND created_at >= ? AND cost_status = 'metered'`,
      )
      .get(workspaceId, isoStart) as unknown as { total: number } | undefined;
    return Number(row?.total ?? 0);
  }
}
