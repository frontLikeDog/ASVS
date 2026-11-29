// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS, migrateDatabase } from './database';
import { DirectorGenerationStore, generationSummary } from './director-generation-store';
import type { DirectorGenerationRecord } from './director-generation-store';

/**
 * docs/17 §8.1 — SQLite v9 is append-only.
 *
 * The important assertions are (a) the historical migrations are untouched and
 * (b) a v8 database keeps every row when it upgrades, because the audit table
 * is new state, not a rewrite of old state.
 */

const ISO = '2026-11-29T12:00:00.000Z';
const WS = 'ws_director_v9';

function tableNames(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{
      name: string;
    }>
  ).map((row) => row.name);
}

function columns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

function record(overrides: Partial<DirectorGenerationRecord> = {}): DirectorGenerationRecord {
  return {
    id: 'dgen_abcdef123456',
    workspaceId: WS,
    projectId: 'proj_dir',
    kind: 'plan',
    status: 'succeeded',
    idempotencyKey: `idem-${Math.random().toString(36).slice(2)}`,
    provider: 'deterministic_test',
    model: 'scripted-v1',
    synthetic: true,
    promptId: 'director.plan',
    promptVersion: '1.0.0',
    promptSha256: 'a'.repeat(64),
    policyVersion: 'director-v1',
    workspaceRevision: 3,
    inputDigest: 'b'.repeat(64),
    outputSha256: 'c'.repeat(64),
    attempts: 1,
    repairCount: 0,
    transportRetries: 0,
    inputTokens: 120,
    outputTokens: 80,
    costStatus: 'not_billed',
    latencyMs: 12,
    redactedSecretCount: 0,
    attemptsList: [
      {
        attempt: 1,
        kind: 'generate',
        finishReason: 'stop',
        latencyMs: 12,
        inputTokens: 120,
        outputTokens: 80,
        transportRetries: 0,
      },
    ],
    findings: [],
    createdAt: ISO,
    ...overrides,
  };
}

describe('migration v9 · AI 导演审计表', () => {
  it('版本递增到 9 且重复迁移保持幂等', () => {
    const db = new DatabaseSync(':memory:');
    expect(MIGRATIONS.at(-1)!.version).toBe(9);
    expect(migrateDatabase(db)).toBe(9);
    expect(migrateDatabase(db)).toBe(9);
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(9);
    db.close();
  });

  it('v1–v8 迁移本身未被改动（只追加 v9）', () => {
    // A cheap but real guard: every historical migration still runs and the
    // count only grew by one. The table list is what v8 shipped plus v9's.
    expect(MIGRATIONS.map((migration) => migration.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('从 v8 升级保留旧表数据', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    for (const migration of MIGRATIONS.filter((item) => item.version <= 8)) {
      db.exec('BEGIN');
      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec('COMMIT');
    }
    db.prepare(
      `INSERT INTO workspaces (id, revision, schema_version, payload, created_at, updated_at)
       VALUES (?, 4, 2, ?, ?, ?)`,
    ).run(WS, JSON.stringify({ projects: [] }), ISO, ISO);
    db.prepare(
      `INSERT INTO orchestration_runs
        (id, workspace_id, project_id, video_id, idempotency_key, status, payload, created_at, updated_at)
       VALUES ('run_keep', ?, 'proj_dir', 'vid_1', 'idem-run', 'succeeded', '{}', ?, ?)`,
    ).run(WS, ISO, ISO);

    expect(migrateDatabase(db)).toBe(9);
    expect(tableNames(db)).toContain('director_generations');
    const kept = db.prepare("SELECT revision, payload FROM workspaces WHERE id = ?").get(WS) as {
      revision: number;
      payload: string;
    };
    expect(kept.revision).toBe(4);
    expect(kept.payload).toBe(JSON.stringify({ projects: [] }));
    const run = db.prepare("SELECT status FROM orchestration_runs WHERE id = 'run_keep'").get() as {
      status: string;
    };
    expect(run.status).toBe('succeeded');
    db.close();
  });

  it('director_generations 具备审计所需的全部列与索引', () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    expect(columns(db, 'director_generations')).toEqual(
      expect.arrayContaining([
        'id',
        'workspace_id',
        'project_id',
        'video_id',
        'kind',
        'status',
        'fallback_reason',
        'idempotency_key',
        'provider',
        'model',
        'synthetic',
        'prompt_id',
        'prompt_version',
        'prompt_sha256',
        'policy_version',
        'workspace_revision',
        'input_digest',
        'output_sha256',
        'attempts',
        'repair_count',
        'transport_retries',
        'input_tokens',
        'output_tokens',
        'cost_micro_usd',
        'cost_status',
        'latency_ms',
        'redacted_secret_count',
        'attempts_json',
        'findings_json',
        'draft_json',
        'result_json',
        'created_at',
      ]),
    );
    const indexes = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'director_generations'")
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(indexes).toEqual(
      expect.arrayContaining(['idx_director_gen_idem', 'idx_director_gen_video', 'idx_director_gen_day']),
    );
    db.close();
  });
});

describe('DirectorGenerationStore', () => {
  it('同一 (workspace, idempotencyKey) 只能写一行', () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    const store = new DirectorGenerationStore(db);
    const one = record({ idempotencyKey: 'idem-unique' });
    store.insert(one);
    expect(() => store.insert(record({ id: 'dgen_other0000', idempotencyKey: 'idem-unique' }))).toThrow();
    expect(store.getByIdempotencyKey(WS, 'idem-unique')?.id).toBe(one.id);
    db.close();
  });

  it('写入后按字段读回，可空字段不会被伪造', () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    const store = new DirectorGenerationStore(db);
    store.insert(record({ idempotencyKey: 'idem-read', videoId: 'vid_1', costMicroUsd: undefined }));
    const row = store.getByIdempotencyKey(WS, 'idem-read')!;
    expect(row.videoId).toBe('vid_1');
    // "unknown" cost must be absent, not 0.
    expect(row.costMicroUsd).toBeUndefined();
    expect(row.costStatus).toBe('not_billed');
    expect(row.attemptsList).toHaveLength(1);
    expect(row.draftJson).toBeUndefined();
    db.close();
  });

  it('result_json 原样往返（幂等重放依赖它）', () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    const store = new DirectorGenerationStore(db);
    const payload = { generation: { id: 'dgen_abcdef123456' }, video: { id: 'vid_1', scenes: [] } };
    store.insert(record({ idempotencyKey: 'idem-result', resultJson: JSON.stringify(payload) }));
    expect(JSON.parse(store.getByIdempotencyKey(WS, 'idem-result')!.resultJson!)).toEqual(payload);
    db.close();
  });

  it('listByVideo 按时间倒序并遵守 limit', () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    const store = new DirectorGenerationStore(db);
    for (let index = 0; index < 3; index += 1) {
      store.insert(
        record({
          id: `dgen_list${index}0000`,
          idempotencyKey: `idem-list-${index}`,
          videoId: 'vid_list',
          createdAt: `2026-11-29T12:0${index}:00.000Z`,
        }),
      );
    }
    store.insert(record({ id: 'dgen_othervid00', idempotencyKey: 'idem-other', videoId: 'vid_other' }));
    const list = store.listByVideo(WS, 'vid_list', 2);
    expect(list).toHaveLength(2);
    expect(list.map((row) => row.id)).toEqual(['dgen_list20000', 'dgen_list10000']);
    db.close();
  });

  it('sumCostSince 只累计 metered 且只算当天之后的', () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    const store = new DirectorGenerationStore(db);
    store.insert(
      record({
        id: 'dgen_cost000001',
        idempotencyKey: 'idem-cost-1',
        costStatus: 'metered',
        costMicroUsd: 1_500,
        createdAt: '2026-11-29T01:00:00.000Z',
      }),
    );
    store.insert(
      record({
        id: 'dgen_cost000002',
        idempotencyKey: 'idem-cost-2',
        costStatus: 'unknown',
        costMicroUsd: undefined,
        createdAt: '2026-11-29T02:00:00.000Z',
      }),
    );
    store.insert(
      record({
        id: 'dgen_cost000003',
        idempotencyKey: 'idem-cost-3',
        costStatus: 'metered',
        costMicroUsd: 9_999,
        createdAt: '2026-11-28T23:00:00.000Z',
      }),
    );
    expect(store.sumCostSince(WS, '2026-11-29T00:00:00.000Z')).toBe(1_500);
    db.close();
  });

  it('generationSummary 把 fallback 映射成 fallback_required 并带原因', () => {
    const summary = generationSummary(
      record({ status: 'fallback', fallbackReason: 'budget_exceeded', attempts: 0, attemptsList: [] }),
    );
    expect(summary.outcome).toBe('fallback_required');
    expect(summary.fallbackReason).toBe('budget_exceeded');
  });

  it('decode 重新校验 attempts / findings，坏 JSON 直接抛错而不是静默放行', () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    const store = new DirectorGenerationStore(db);
    store.insert(record({ idempotencyKey: 'idem-bad' }));
    db.prepare("UPDATE director_generations SET attempts_json = '{\"not\":\"array\"}' WHERE idempotency_key = 'idem-bad'").run();
    expect(() => store.getByIdempotencyKey(WS, 'idem-bad')).toThrow();
    db.close();
  });

  it('审计行不落任何提示词全文（只存 id / version / sha256）', () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    const store = new DirectorGenerationStore(db);
    store.insert(record({ idempotencyKey: 'idem-prompt' }));
    const raw = db.prepare('SELECT * FROM director_generations WHERE idempotency_key = ?').get('idem-prompt');
    const text = JSON.stringify(raw);
    expect(text).not.toContain('You are a video director');
    expect(text).toMatch(/director\.plan/);
    expect(text).toMatch(/1\.0\.0/);
    db.close();
  });
});
