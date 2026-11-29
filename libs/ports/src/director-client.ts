import { type DirectorCommandRequestV1, type DirectorCommandResponseV1, type DirectorGenerationSummaryV1, type DirectorHealthV1, type DirectorPlanRequestV1, type DirectorPlanResponseV1 } from '@asvs/domain/director';

/**
 * Browser-side asynchronous director boundary (Step 5E).
 *
 * `DirectorPort` in `studio-services.ts` stays synchronous and untouched: it
 * remains the offline / rules implementation. This port is the *real* path,
 * loaded lazily over HTTP, and every method may fail — callers fall back to the
 * synchronous port rather than degrading silently.
 */
export interface DirectorClientPort {
  health(): Promise<DirectorHealthV1>;
  createPlan(
    workspaceId: string,
    request: DirectorPlanRequestV1,
    idempotencyKey: string,
  ): Promise<DirectorPlanResponseV1>;
  sendCommand(
    workspaceId: string,
    request: DirectorCommandRequestV1,
    idempotencyKey: string,
  ): Promise<DirectorCommandResponseV1>;
  listGenerations(workspaceId: string, videoId: string): Promise<DirectorGenerationSummaryV1[]>;
}
