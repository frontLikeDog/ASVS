import { directorCommandResponseV1Schema, directorGenerationListResponseV1Schema, directorHealthV1Schema, directorPlanResponseV1Schema, type DirectorCommandRequestV1, type DirectorCommandResponseV1, type DirectorGenerationSummaryV1, type DirectorHealthV1, type DirectorPlanRequestV1, type DirectorPlanResponseV1 } from '@asvs/domain/director';
import type { DirectorClientPort } from '@asvs/ports';
import { z } from 'zod';

export interface HttpDirectorClientOptions {
  /** Same-origin `/api` by default; Vite proxies it to the Fastify server. */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /**
   * Planning a release video is one model round trip plus up to two repairs.
   * docs/17 §10.1 caps the wizard's wait at 90 s, so the request itself may
   * use the whole window; a shorter one would abort a request the server is
   * still working on and turn a slow success into a fallback.
   */
  timeoutMs?: number;
}

/**
 * A refusal the caller must *distinguish* from a transient failure.
 *
 * `director_not_configured` means "this deployment has no director" — the UI
 * shows 「AI 导演未配置」 and uses the rules draft. `director_busy` means "one
 * is already running" — the UI says so and offers a retry. Everything else is
 * a failure of this particular attempt. Collapsing them into one boolean is
 * how a UI ends up claiming the model is broken when it was never installed.
 */
export class DirectorHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'DirectorHttpError';
  }

  /** No director on this deployment; the caller should use the rules draft. */
  get notConfigured(): boolean {
    return this.code === 'director_not_configured';
  }

  /** The workspace changed since the client read it; re-read and retry. */
  get staleRevision(): boolean {
    return this.code === 'workspace_revision_mismatch';
  }
}

const healthResponseSchema = z.object({
  director: directorHealthV1Schema.optional(),
});

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

async function readError(response: Response): Promise<DirectorHttpError> {
  let code = `http_${response.status}`;
  let message = `请求失败（HTTP ${response.status}）`;
  let details: unknown;
  try {
    const body = (await response.json()) as {
      error?: { code?: string; message?: string; details?: unknown };
    };
    if (body.error?.code) code = body.error.code;
    if (body.error?.message) message = body.error.message;
    if (body.error?.details !== undefined) details = body.error.details;
  } catch {
    // Keep the status-based fallback when the body is not JSON.
  }
  return new DirectorHttpError(response.status, code, message, details);
}

/**
 * Browser adapter over the 5E director routes. Loaded lazily by
 * `libs/state/src/director.ts`, so neither this file nor the Zod schemas of
 * `@asvs/domain/director` land in the initial bundle (`bundle-budget.json`).
 *
 * Every response is re-validated: the server compiles the video, but the
 * browser still refuses to render a shape it does not understand. A server
 * bug that dropped `claimIds` would otherwise be committed to the workspace
 * and only surface in 5A.
 */
export class HttpDirectorClient implements DirectorClientPort {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: HttpDirectorClientOptions = {}) {
    this.baseUrl = trimTrailingSlash(options.baseUrl ?? '/api');
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? 90_000;
  }

  private url(workspaceId: string, suffix: string): string {
    return `${this.baseUrl}/v1/workspaces/${encodeURIComponent(workspaceId)}/director${suffix}`;
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    try {
      return await this.fetchImpl(path, {
        ...init,
        headers: {
          accept: 'application/json',
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...(init.headers as Record<string, string> | undefined),
        },
        signal: this.timeoutMs > 0 ? AbortSignal.timeout(this.timeoutMs) : undefined,
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new DirectorHttpError(
          0,
          'request_timeout',
          'AI 导演响应超时，本次将使用规则草案并标注需人工确认。',
        );
      }
      throw new DirectorHttpError(
        0,
        'api_unreachable',
        '无法连接本机 ASVS API（请先运行 pnpm dev:api 或 pnpm dev:stack）。',
      );
    }
  }

  /**
   * `/v1/health` already carries a `director` block; a server older than 5E
   * omits it, and an omitted block means "no director", never "assume AI".
   */
  async health(): Promise<DirectorHealthV1> {
    const response = await this.request(`${this.baseUrl}/v1/health`);
    if (!response.ok) throw await readError(response);
    const parsed = healthResponseSchema.parse(await response.json());
    if (!parsed.director) {
      throw new DirectorHttpError(
        response.status,
        'director_not_configured',
        'AI 导演未配置，请使用规则草案。',
      );
    }
    return parsed.director;
  }

  async createPlan(
    workspaceId: string,
    request: DirectorPlanRequestV1,
    idempotencyKey: string,
  ): Promise<DirectorPlanResponseV1> {
    const response = await this.request(this.url(workspaceId, '/plans'), {
      method: 'POST',
      headers: { 'idempotency-key': idempotencyKey },
      body: JSON.stringify(request),
    });
    if (!response.ok) throw await readError(response);
    return directorPlanResponseV1Schema.parse(await response.json());
  }

  async sendCommand(
    workspaceId: string,
    request: DirectorCommandRequestV1,
    idempotencyKey: string,
  ): Promise<DirectorCommandResponseV1> {
    const response = await this.request(this.url(workspaceId, '/commands'), {
      method: 'POST',
      headers: { 'idempotency-key': idempotencyKey },
      body: JSON.stringify(request),
    });
    if (!response.ok) throw await readError(response);
    return directorCommandResponseV1Schema.parse(await response.json());
  }

  async listGenerations(
    workspaceId: string,
    videoId: string,
  ): Promise<DirectorGenerationSummaryV1[]> {
    const search = new URLSearchParams({ videoId });
    const response = await this.request(this.url(workspaceId, `/generations?${search.toString()}`));
    if (!response.ok) throw await readError(response);
    return directorGenerationListResponseV1Schema.parse(await response.json()).generations;
  }
}
