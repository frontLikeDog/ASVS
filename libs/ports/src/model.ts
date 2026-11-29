/**
 * Provider-agnostic text model boundary (Step 5E).
 *
 * `ModelPort` knows nothing about directors or videos: it sends a prompt and
 * returns text. That keeps the director rules in `apps/api/src/director/` and
 * lets a later LLM feature reuse the same adapters, budget and redaction.
 *
 * Rules that must never regress (mirrors the 5B TTS adapter):
 * - without an API key `isConfigured()` is false, so callers fail closed;
 * - 401/403 are never retried;
 * - 429/5xx back off (honouring `Retry-After`), at most `maxRetries` times;
 * - the key never appears in an error message, a log or a response body;
 * - `usage` is only ever what the provider reported — never estimated.
 */

export type ModelRole = 'system' | 'user' | 'assistant';

export interface ModelMessage {
  role: ModelRole;
  content: string;
}

export type ModelResponseFormat =
  | { type: 'json_schema'; name: string; schema: Record<string, unknown>; strict: boolean }
  | { type: 'json_object' }
  | { type: 'text' };

export interface ModelGenerateRequest {
  /** Prompt registry id, e.g. `director.plan`. Audit metadata only. */
  promptId: string;
  /** Registry version, e.g. `1.0.0`. */
  promptVersion: string;
  messages: ModelMessage[];
  responseFormat: ModelResponseFormat;
  temperature: number;
  maxOutputTokens: number;
  /** Forwarded as `Idempotency-Key` when the provider supports it. */
  idempotencyKey: string;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
}

export type ModelFinishReason = 'stop' | 'length' | 'content_filter' | 'other';

export interface ModelGenerateResult {
  text: string;
  finishReason: ModelFinishReason;
  /** Undefined when the provider did not report usage. Never estimated. */
  usage?: ModelUsage;
  provider: string;
  /** The model the provider actually served, not necessarily the requested one. */
  model: string;
  requestId?: string;
  latencyMs: number;
  /** True for `deterministic_test`: the UI must label it as not real AI. */
  synthetic: boolean;
  /** Transport-level retries the adapter performed for this call. */
  transportRetries: number;
}

/** Provider errors may carry the number of transport retries already spent. */
export type ModelProviderErrorWithRetries = ModelProviderError & { transportRetries?: number };

export type ModelProviderErrorCode =
  | 'not_configured'
  | 'auth_failed'
  | 'rate_limited'
  | 'timeout'
  | 'content_filtered'
  | 'bad_request'
  | 'provider_error';

export class ModelProviderError extends Error {
  constructor(
    readonly code: ModelProviderErrorCode,
    message: string,
    readonly retryable: boolean,
    readonly retryAfterMs?: number,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = 'ModelProviderError';
  }
}

export interface ModelHealth {
  configured: boolean;
  provider: string;
  model: string;
  synthetic: boolean;
  jsonMode: 'json_schema' | 'json_object' | 'none';
}

export interface ModelPort {
  readonly providerName: string;
  isConfigured(): boolean;
  health(): ModelHealth;
  generate(request: ModelGenerateRequest, signal?: AbortSignal): Promise<ModelGenerateResult>;
}

export interface ModelRuntimeConfig {
  provider: 'unconfigured' | 'openai_compatible' | 'deterministic_test';
  apiUrl?: string;
  apiKey?: string;
  model: string;
  jsonMode: 'json_schema' | 'json_object' | 'none';
  timeoutMs: number;
  maxRetries: number;
  temperature: number;
  maxOutputTokens: number;
}
