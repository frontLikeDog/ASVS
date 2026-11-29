import type {
  ModelGenerateRequest,
  ModelGenerateResult,
  ModelHealth,
  ModelPort,
  ModelProviderError,
  ModelProviderErrorWithRetries,
  ModelRuntimeConfig,
} from '@asvs/ports';
import { ModelProviderError as ModelProviderErrorCtor } from '@asvs/ports';
import { redactSecrets } from '../../github/redact';

/**
 * OpenAI-compatible `/v1/chat/completions` adapter (Step 5E).
 *
 * Same transport rules as the 5B speech adapter, deliberately:
 * - no key → `isConfigured()` false, the caller fails closed (503);
 * - 401/403 are `auth_failed` and are **never** retried;
 * - 429/5xx/network/timeout retry with `Retry-After` or jittered backoff,
 *   at most `maxRetries` times;
 * - the key appears only in the `Authorization` header — never in a message,
 *   a log or a thrown error.
 *
 * Request-level choices that are *not* automatic:
 * - `response_format` is sent exactly as configured. A provider that rejects
 *   `json_schema` gets a `bad_request` error naming the env var to change;
 *   the adapter never silently downgrades the mode, because that would change
 *   behaviour without anyone deciding to.
 */

const RETRY_BASE_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 8_000;
const DEFAULT_PATH = '/v1/chat/completions';
const MAX_RESPONSE_BYTES = 256 * 1024;

export interface OpenAiCompatibleModelOptions {
  config: ModelRuntimeConfig;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onRetry?: (info: { attempt: number; delayMs: number; reason: string; httpStatus?: number }) => void;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Parses `Retry-After` seconds or HTTP-date. Returns undefined when unusable. */
export function parseRetryAfterMs(value: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.max(0, Math.round(Number(trimmed) * 1000));
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return undefined;
  return Math.max(0, dateMs - nowMs);
}

/** Exponential backoff with full jitter, capped so CI cannot stall. */
export function backoffDelayMs(attempt: number, random: () => number): number {
  const exponential = Math.min(MAX_RETRY_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
  return Math.round(exponential * (0.5 + random() * 0.5));
}

interface ChatCompletionBody {
  choices?: Array<{
    message?: { content?: unknown; refusal?: unknown };
    finish_reason?: unknown;
  }>;
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
  model?: unknown;
  error?: { code?: unknown; message?: unknown; type?: unknown };
}

function mapFinishReason(raw: unknown): ModelGenerateResult['finishReason'] {
  if (raw === 'stop' || raw === 'length' || raw === 'content_filter') return raw;
  return 'other';
}

export class OpenAiCompatibleModelAdapter implements ModelPort {
  readonly providerName = 'openai_compatible';
  private readonly config: ModelRuntimeConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly onRetry?: OpenAiCompatibleModelOptions['onRetry'];

  constructor(options: OpenAiCompatibleModelOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    this.onRetry = options.onRetry;
  }

  isConfigured(): boolean {
    return Boolean(this.config.apiUrl && this.config.apiKey && this.config.model);
  }

  health(): ModelHealth {
    return {
      configured: this.isConfigured(),
      provider: this.providerName,
      model: this.config.model,
      synthetic: false,
      jsonMode: this.config.jsonMode,
    };
  }

  async generate(
    request: ModelGenerateRequest,
    signal?: AbortSignal,
  ): Promise<ModelGenerateResult> {
    if (!this.isConfigured()) {
      throw new ModelProviderErrorCtor(
        'not_configured',
        '未配置 AI 模型服务（ASVS_DIRECTOR_API_URL / ASVS_DIRECTOR_API_KEY / ASVS_DIRECTOR_MODEL）。',
        false,
      );
    }

    const endpoint = this.endpoint();
    const body = JSON.stringify(this.body(request));
    const maxAttempts = this.config.maxRetries + 1;
    let lastError: ModelProviderError | undefined;
    let transportRetries = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const startedAt = Date.now();
      let response: Response;
      try {
        response = await this.post(endpoint, body, request, signal);
      } catch (error) {
        const providerError =
          error instanceof ModelProviderErrorCtor
            ? error
            : new ModelProviderErrorCtor(
                'provider_error',
                `AI 模型网络请求失败：${error instanceof Error ? redactSecrets(error.name) : 'Error'}`,
                true,
              );
        lastError = providerError;
        if (!providerError.retryable || attempt >= maxAttempts) {
          throw withRetries(providerError, transportRetries);
        }
        const delayMs = providerError.retryAfterMs ?? backoffDelayMs(attempt, this.random);
        transportRetries += 1;
        this.onRetry?.({ attempt, delayMs, reason: providerError.code, httpStatus: providerError.httpStatus });
        await this.sleep(delayMs);
        continue;
      }

      if (response.ok) {
        const text = await readBoundedText(response);
        const parsed = parseBody(text);
        if (!parsed.ok) {
          throw withRetries(
            new ModelProviderErrorCtor('provider_error', parsed.message, false, undefined, response.status),
            transportRetries,
          );
        }
        const choice = parsed.body.choices?.[0];
        const content = choice?.message?.content;
        if (typeof content !== 'string' || content.trim().length === 0) {
          const refused = typeof choice?.message?.refusal === 'string' && choice.message.refusal.length > 0;
          throw withRetries(
            new ModelProviderErrorCtor(
              refused ? 'content_filtered' : 'provider_error',
              refused ? 'AI 模型拒绝了该请求（content filter）。' : 'AI 模型返回了空内容。',
              false,
              undefined,
              response.status,
            ),
            transportRetries,
          );
        }
        const finishReason = mapFinishReason(choice?.finish_reason);
        const usage = readUsage(parsed.body);
        return {
          text: content,
          finishReason,
          ...(usage ? { usage } : {}),
          provider: this.providerName,
          model:
            typeof parsed.body.model === 'string' && parsed.body.model.trim()
              ? parsed.body.model.trim()
              : this.config.model,
          ...(response.headers.get('x-request-id')
            ? { requestId: response.headers.get('x-request-id')! }
            : {}),
          latencyMs: Date.now() - startedAt,
          synthetic: false,
          transportRetries,
        };
      }

      const error = await this.toError(response, attempt, maxAttempts);
      lastError = error;
      if (!error.retryable || attempt >= maxAttempts) {
        throw withRetries(error, transportRetries);
      }
      const delayMs = error.retryAfterMs ?? backoffDelayMs(attempt, this.random);
      transportRetries += 1;
      this.onRetry?.({ attempt, delayMs, reason: error.code, httpStatus: error.httpStatus });
      await this.sleep(delayMs);
    }

    throw withRetries(
      lastError ?? new ModelProviderErrorCtor('provider_error', 'AI 模型调用失败。', true),
      transportRetries,
    );
  }

  private body(request: ModelGenerateRequest): Record<string, unknown> {
    const format =
      this.config.jsonMode === 'json_schema'
        ? {
            response_format: {
              type: 'json_schema',
              json_schema: {
                name: request.responseFormat.type === 'json_schema' ? request.responseFormat.name : 'output',
                strict: request.responseFormat.type === 'json_schema' ? request.responseFormat.strict : true,
                schema:
                  request.responseFormat.type === 'json_schema'
                    ? request.responseFormat.schema
                    : { type: 'object' },
              },
            },
          }
        : this.config.jsonMode === 'json_object'
          ? { response_format: { type: 'json_object' } }
          : {};
    return {
      model: this.config.model,
      messages: request.messages.map((message) => ({ role: message.role, content: message.content })),
      temperature: request.temperature,
      max_tokens: request.maxOutputTokens,
      ...format,
    };
  }

  /**
   * Accepts all three base-URL shapes operators actually paste:
   *   https://host              → https://host/v1/chat/completions
   *   https://host/v1           → https://host/v1/chat/completions
   *   https://host/v1/chat/completions → unchanged
   * A provider endpoint commonly ends in `/v1`, and appending the full default
   * path produced `/v1/v1/chat/completions` (a 404 against a real vendor).
   */
  private endpoint(): string {
    const base = this.config.apiUrl!.replace(/\/+$/, '');
    if (base.endsWith('/chat/completions')) return base;
    if (/\/v\d+$/.test(base)) return `${base}/chat/completions`;
    return `${base}${DEFAULT_PATH}`;
  }

  private async post(
    endpoint: string,
    body: string,
    request: ModelGenerateRequest,
    signal?: AbortSignal,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);
    timeout.unref?.();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'Idempotency-Key': request.idempotencyKey,
        },
        body,
        signal: controller.signal,
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';
      if (signal?.aborted) {
        throw new ModelProviderErrorCtor('provider_error', 'AI 模型请求被调用方取消。', false);
      }
      if (controller.signal.aborted || name === 'AbortError' || name === 'TimeoutError') {
        throw new ModelProviderErrorCtor(
          'timeout',
          `AI 模型请求超时（${this.config.timeoutMs}ms）。`,
          true,
        );
      }
      throw new ModelProviderErrorCtor(
        'provider_error',
        `AI 模型网络请求失败：${redactSecrets(name)}`,
        true,
      );
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private async toError(
    response: Response,
    attempt: number,
    maxAttempts: number,
  ): Promise<ModelProviderError> {
    const status = response.status;
    const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
    const detail = await safeBody(response);

    if (status === 401 || status === 403) {
      return new ModelProviderErrorCtor(
        'auth_failed',
        `AI 模型服务拒绝了凭证（HTTP ${status}）。请检查 ASVS_DIRECTOR_API_KEY 是否有效。`,
        false,
        undefined,
        status,
      );
    }
    if (status === 429) {
      return new ModelProviderErrorCtor(
        'rate_limited',
        `AI 模型服务限流（HTTP 429，第 ${attempt}/${maxAttempts} 次）。${detail}`,
        true,
        retryAfterMs,
        status,
      );
    }
    if (status >= 500) {
      return new ModelProviderErrorCtor(
        'provider_error',
        `AI 模型服务暂时不可用（HTTP ${status}，第 ${attempt}/${maxAttempts} 次）。${detail}`,
        true,
        retryAfterMs,
        status,
      );
    }
    if (status === 400 && /response_format|json_schema/i.test(detail)) {
      return new ModelProviderErrorCtor(
        'bad_request',
        `AI 模型服务不支持当前的 response_format（HTTP 400）。请把 ASVS_DIRECTOR_JSON_MODE 改为 json_object 或 none 后重试。`,
        false,
        retryAfterMs,
        status,
      );
    }
    if (status === 400 && /content|filter|policy|safety/i.test(detail)) {
      return new ModelProviderErrorCtor(
        'content_filtered',
        `AI 模型服务因内容策略拒绝了请求（HTTP 400）。`,
        false,
        retryAfterMs,
        status,
      );
    }
    return new ModelProviderErrorCtor(
      'provider_error',
      `AI 模型请求被拒绝（HTTP ${status}）。${detail}`,
      false,
      retryAfterMs,
      status,
    );
  }
}

function withRetries(error: ModelProviderError, transportRetries: number): ModelProviderError {
  if (transportRetries > 0) {
    (error as ModelProviderErrorWithRetries).transportRetries = transportRetries;
  }
  return error;
}

function readUsage(body: ChatCompletionBody): { inputTokens: number; outputTokens: number } | undefined {
  const input = body.usage?.prompt_tokens;
  const output = body.usage?.completion_tokens;
  if (
    typeof input !== 'number' ||
    typeof output !== 'number' ||
    !Number.isFinite(input) ||
    !Number.isFinite(output) ||
    input < 0 ||
    output < 0
  ) {
    return undefined;
  }
  return { inputTokens: Math.round(input), outputTokens: Math.round(output) };
}

function parseBody(text: string): { ok: true; body: ChatCompletionBody } | { ok: false; message: string } {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object') return { ok: false, message: 'AI 模型返回了非对象 JSON。' };
    return { ok: true, body: parsed as ChatCompletionBody };
  } catch {
    return { ok: false, message: 'AI 模型返回了非法 JSON。' };
  }
}

/** Reads at most `MAX_RESPONSE_BYTES`; a proxy error page must not be echoed. */
async function readBoundedText(response: Response): Promise<string> {
  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const slice = bytes.byteLength > MAX_RESPONSE_BYTES ? bytes.slice(0, MAX_RESPONSE_BYTES) : bytes;
  return new TextDecoder().decode(slice);
}

async function safeBody(response: Response): Promise<string> {
  try {
    const text = (await readBoundedText(response)).slice(0, 300).trim();
    if (!text) return '';
    return redactSecrets(text).replace(/\s+/g, ' ');
  } catch {
    return '';
  }
}
