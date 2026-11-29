import { directorCommandRequestV1Schema, directorPlanRequestV1Schema, type DirectorCommandResponseV1, type DirectorPlanResponseV1 } from '@asvs/domain/director';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DirectorService } from '../director/director-service';
import { DirectorHttpError } from '../director/director-service';

/**
 * Step 5E director routes (docs/17 §9).
 *
 * Trust boundary: the request body carries only intent + brief + the revision
 * the client started from. Features, claims, evidence, assets and the video are
 * read from the server's SQLite workspace; extra body fields are rejected by
 * `.strict()` so a client cannot smuggle facts in.
 */

const workspaceIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const listQuerySchema = z
  .object({ videoId: z.string().trim().min(1).max(200) })
  .strict();

function errorBody(code: string, message: string, details?: unknown) {
  return { error: { code, message, ...(details === undefined ? {} : { details }) } };
}

function idempotencyKey(request: { headers: Record<string, unknown>; body: unknown }): string | null {
  const raw = request.headers['idempotency-key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 8 || trimmed.length > 200) return null;
  return trimmed;
}

/**
 * `null` means this deployment has no director at all. The routes are still
 * registered and answer 503 `director_not_configured`: a 404 would be
 * indistinguishable from a typo, and the browser keys the 「AI 导演未配置」
 * label off this exact code (docs/17 §9).
 */
const NOT_CONFIGURED = () => ({
  code: 503 as const,
  body: errorBody('director_not_configured', 'AI 导演未配置，请使用规则草案。'),
});

export function registerDirectorRoutes(app: FastifyInstance, director: DirectorService | null): void {
  const base = '/v1/workspaces/:workspaceId/director';

  app.post<{ Params: { workspaceId: string } }>(`${base}/plans`, async (request, reply) => {
    const id = workspaceIdSchema.safeParse(request.params.workspaceId);
    if (!id.success) return reply.code(400).send(errorBody('invalid_workspace_id', '工作区 ID 无效。'));

    const key = idempotencyKey(request as unknown as { headers: Record<string, unknown>; body: unknown });
    if (!key) {
      return reply
        .code(400)
        .send(errorBody('invalid_request', '缺少有效的 Idempotency-Key 请求头（8–200 字符）。'));
    }
    const body = directorPlanRequestV1Schema.safeParse(request.body);
    if (!body.success) {
      return reply
        .code(400)
        .send(errorBody('invalid_request', '请求体不符合 DirectorPlanRequestV1。', body.error.issues));
    }
    if (!director) {
      const unavailable = NOT_CONFIGURED();
      return reply.code(unavailable.code).send(unavailable.body);
    }

    const controller = new AbortController();
    const onClose = () => controller.abort();
    request.raw.on('close', onClose);
    try {
      const response: DirectorPlanResponseV1 = await director.createPlan(
        id.data,
        body.data,
        key,
        controller.signal,
      );
      return reply.code(200).send(response);
    } catch (error) {
      return sendDirectorError(reply, error);
    } finally {
      request.raw.off('close', onClose);
    }
  });

  app.post<{ Params: { workspaceId: string } }>(`${base}/commands`, async (request, reply) => {
    const id = workspaceIdSchema.safeParse(request.params.workspaceId);
    if (!id.success) return reply.code(400).send(errorBody('invalid_workspace_id', '工作区 ID 无效。'));

    const key = idempotencyKey(request as unknown as { headers: Record<string, unknown>; body: unknown });
    if (!key) {
      return reply
        .code(400)
        .send(errorBody('invalid_request', '缺少有效的 Idempotency-Key 请求头（8–200 字符）。'));
    }
    const body = directorCommandRequestV1Schema.safeParse(request.body);
    if (!body.success) {
      return reply
        .code(400)
        .send(errorBody('invalid_request', '请求体不符合 DirectorCommandRequestV1。', body.error.issues));
    }
    if (!director) {
      const unavailable = NOT_CONFIGURED();
      return reply.code(unavailable.code).send(unavailable.body);
    }

    const controller = new AbortController();
    const onClose = () => controller.abort();
    request.raw.on('close', onClose);
    try {
      const response: DirectorCommandResponseV1 = await director.sendCommand(
        id.data,
        body.data,
        key,
        controller.signal,
      );
      return reply.code(200).send(response);
    } catch (error) {
      return sendDirectorError(reply, error);
    } finally {
      request.raw.off('close', onClose);
    }
  });

  app.get<{ Params: { workspaceId: string } }>(`${base}/generations`, async (request, reply) => {
    const id = workspaceIdSchema.safeParse(request.params.workspaceId);
    if (!id.success) return reply.code(400).send(errorBody('invalid_workspace_id', '工作区 ID 无效。'));
    const query = listQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send(errorBody('invalid_request', '需要提供 videoId 查询参数。'));
    }
    // An unconfigured deployment has no audit rows to show, but the panel
    // renders an empty list rather than an error.
    if (!director) return { generations: [] };
    return { generations: director.listGenerations(id.data, query.data.videoId) };
  });
}

function sendDirectorError(
  reply: { code(status: number): { send(body: unknown): unknown } },
  error: unknown,
): unknown {
  if (error instanceof DirectorHttpError) {
    return reply.code(error.httpStatus).send(errorBody(error.code, error.message, error.details));
  }
  // `DirectorService` catches provider and internal errors itself; reaching
  // here means a programming bug. It still must not leak a stack or a secret.
  return reply
    .code(500)
    .send(errorBody('director_internal_error', 'AI 导演处理请求时发生内部错误。'));
}
