// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { ModelGenerateRequest, ModelRuntimeConfig } from '@asvs/ports';
import { ModelProviderError } from '@asvs/ports';
import {
  OpenAiCompatibleModelAdapter,
  backoffDelayMs,
  parseRetryAfterMs,
} from './openai-compatible-model';

/**
 * docs/17 §9.2 / §11.1 — the transport contract, asserted without a network.
 *
 * The rules are the 5B speech adapter's: no key → never call; 401/403 → one
 * call, no retry; 429 → honour `Retry-After`; 5xx → backoff; abort → no retry;
 * the key never appears in an error.
 */

const API_KEY = 'sk-test-SECRET-DO-NOT-LEAK-1234567890';

function config(overrides: Partial<ModelRuntimeConfig> = {}): ModelRuntimeConfig {
  return {
    provider: 'openai_compatible',
    apiUrl: 'https://llm.example.com',
    apiKey: API_KEY,
    model: 'gpt-test',
    jsonMode: 'json_schema',
    timeoutMs: 5_000,
    maxRetries: 2,
    temperature: 0.2,
    maxOutputTokens: 1_000,
    ...overrides,
  };
}

function request(overrides: Partial<ModelGenerateRequest> = {}): ModelGenerateRequest {
  return {
    promptId: 'director.plan',
    promptVersion: '1.0.0',
    messages: [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'user' },
    ],
    responseFormat: { type: 'json_schema', name: 'director_plan_v1', schema: { type: 'object' }, strict: true },
    temperature: 0.2,
    maxOutputTokens: 1_000,
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

function completion(body: Record<string, unknown> = {}, init: ResponseInit = {}): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
      model: 'gpt-test-2026-01',
      ...body,
    }),
    { status: 200, headers: { 'content-type': 'application/json', 'x-request-id': 'req_abc' }, ...init },
  );
}

function errorResponse(status: number, text = `upstream ${status}`, headers: Record<string, string> = {}): Response {
  return new Response(text, { status, headers });
}

describe('OpenAiCompatibleModelAdapter · 配置', () => {
  it('缺 key 时 isConfigured=false 且从不发请求', async () => {
    const fetchImpl = vi.fn();
    const adapter = new OpenAiCompatibleModelAdapter({
      config: config({ apiKey: undefined }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(adapter.isConfigured()).toBe(false);
    expect(adapter.health()).toMatchObject({ configured: false, synthetic: false });
    await expect(adapter.generate(request())).rejects.toMatchObject({ code: 'not_configured', retryable: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('health 不含 key 与 URL', () => {
    const adapter = new OpenAiCompatibleModelAdapter({ config: config(), fetchImpl: vi.fn() as unknown as typeof fetch });
    expect(JSON.stringify(adapter.health())).not.toContain(API_KEY);
    expect(JSON.stringify(adapter.health())).not.toContain('llm.example.com');
  });
});

describe('OpenAiCompatibleModelAdapter · 成功响应', () => {
  it('解析 content / finish_reason / usage / requestId / 实际模型名', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(completion());
    const adapter = new OpenAiCompatibleModelAdapter({
      config: config(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const result = await adapter.generate(request());
    expect(result.text).toBe('{"ok":true}');
    expect(result.finishReason).toBe('stop');
    expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 50 });
    expect(result.requestId).toBe('req_abc');
    // Provider-reported model wins over the configured one.
    expect(result.model).toBe('gpt-test-2026-01');
    expect(result.synthetic).toBe(false);
    expect(result.transportRetries).toBe(0);
  });

  it('供应商未给 usage 时不填（绝不估算）', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(completion({ usage: undefined }));
    const adapter = new OpenAiCompatibleModelAdapter({ config: config(), fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await adapter.generate(request());
    expect(result.usage).toBeUndefined();
  });

  it('请求头带 Bearer 与幂等键，body 按 jsonMode 发送 response_format', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(completion());
    const adapter = new OpenAiCompatibleModelAdapter({ config: config(), fetchImpl: fetchImpl as unknown as typeof fetch });
    await adapter.generate(request());
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://llm.example.com/v1/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${API_KEY}`);
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe('idem-1');
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.response_format).toMatchObject({ type: 'json_schema', json_schema: { name: 'director_plan_v1', strict: true } });
  });

  it('json_object / none 模式只发送配置要求的格式', async () => {
    for (const [mode, expected] of [
      ['json_object', { type: 'json_object' }],
      ['none', undefined],
    ] as const) {
      const fetchImpl = vi.fn().mockResolvedValue(completion());
      const adapter = new OpenAiCompatibleModelAdapter({
        config: config({ jsonMode: mode }),
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      await adapter.generate(request());
      const body = JSON.parse((fetchImpl.mock.calls[0] as [string, RequestInit])[1].body as string) as Record<string, unknown>;
      expect(body.response_format).toEqual(expected);
    }
  });

  it('API_URL 已以 /chat/completions 结尾时不再拼接', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(completion());
    const adapter = new OpenAiCompatibleModelAdapter({
      config: config({ apiUrl: 'https://llm.example.com/api/chat/completions' }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await adapter.generate(request());
    expect((fetchImpl.mock.calls[0] as [string])[0]).toBe('https://llm.example.com/api/chat/completions');
  });

  it('API_URL 已以 /v1 结尾时只补 /chat/completions，不重复版本段', async () => {
    // The real-vendor shape: operators paste the base URL their SDK documents,
    // which almost always ends in /v1. Appending the full default path here
    // produced /v1/v1/chat/completions and a 404 that looked like a network
    // failure (`provider_error`, retries=0) in the audit row.
    for (const apiUrl of ['https://llm.example.com/v1', 'https://llm.example.com/v1/']) {
      const fetchImpl = vi.fn().mockResolvedValue(completion());
      const adapter = new OpenAiCompatibleModelAdapter({
        config: config({ apiUrl }),
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      await adapter.generate(request());
      expect((fetchImpl.mock.calls[0] as [string])[0]).toBe('https://llm.example.com/v1/chat/completions');
    }
  });
});

describe('OpenAiCompatibleModelAdapter · 故障与重试', () => {
  it('401 只调用一次，错误信息不含 key，且 retryable=false', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(errorResponse(401));
    const adapter = new OpenAiCompatibleModelAdapter({
      config: config(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: vi.fn(async () => undefined),
    });
    const error = await adapter.generate(request()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error).toMatchObject({ code: 'auth_failed', retryable: false });
    expect((error as Error).message).not.toContain(API_KEY);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('403 同样不重试', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(errorResponse(403));
    const adapter = new OpenAiCompatibleModelAdapter({
      config: config(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: vi.fn(async () => undefined),
    });
    await expect(adapter.generate(request())).rejects.toMatchObject({ code: 'auth_failed' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('429 遵守 Retry-After 并最终成功，transportRetries=1', async () => {
    const sleep = vi.fn(async () => undefined);
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(429, 'slow down', { 'retry-after': '2' }))
      .mockResolvedValueOnce(completion());
    const adapter = new OpenAiCompatibleModelAdapter({
      config: config(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep,
    });
    const result = await adapter.generate(request());
    expect(result.transportRetries).toBe(1);
    expect(sleep).toHaveBeenCalledWith(2_000);
  });

  it('5xx 指数退避后耗尽，抛 provider_error', async () => {
    const sleep = vi.fn(async () => undefined);
    const fetchImpl = vi.fn().mockResolvedValue(errorResponse(503));
    const adapter = new OpenAiCompatibleModelAdapter({
      config: config({ maxRetries: 2 }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep,
      random: () => 1,
    });
    await expect(adapter.generate(request())).rejects.toMatchObject({ code: 'provider_error', retryable: true });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('超时抛 timeout 并重试', async () => {
    const sleep = vi.fn(async () => undefined);
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      .mockResolvedValueOnce(completion());
    const adapter = new OpenAiCompatibleModelAdapter({
      config: config(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep,
    });
    const result = await adapter.generate(request());
    expect(result.transportRetries).toBe(1);
  });

  it('调用方取消不重试', async () => {
    const controller = new AbortController();
    controller.abort();
    const sleep = vi.fn(async () => undefined);
    const fetchImpl = vi.fn().mockImplementation(async () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    const adapter = new OpenAiCompatibleModelAdapter({
      config: config(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep,
    });
    await expect(adapter.generate(request(), controller.signal)).rejects.toMatchObject({ retryable: false });
    expect(sleep).not.toHaveBeenCalled();
  });

  it('response_format 不被支持时给出明确的 400 提示，且不自动降级模式', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(errorResponse(400, 'response_format json_schema is not supported'));
    const adapter = new OpenAiCompatibleModelAdapter({
      config: config(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: vi.fn(async () => undefined),
    });
    const error = await adapter.generate(request()).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'bad_request', retryable: false });
    expect((error as Error).message).toContain('ASVS_DIRECTOR_JSON_MODE');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('空 content / refusal 映射为 content_filtered', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: null, refusal: 'blocked' }, finish_reason: 'content_filter' }] }), {
        status: 200,
      }),
    );
    const adapter = new OpenAiCompatibleModelAdapter({
      config: config(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(adapter.generate(request())).rejects.toMatchObject({ code: 'content_filtered' });
  });

  it('响应体超过 256 KB 时被截断，不把代理错误页整页回显', async () => {
    const huge = 'x'.repeat(300 * 1024);
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(huge, { status: 500 }),
    );
    const adapter = new OpenAiCompatibleModelAdapter({
      config: config({ maxRetries: 0 }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: vi.fn(async () => undefined),
    });
    const error = await adapter.generate(request()).catch((caught: unknown) => caught);
    expect((error as Error).message.length).toBeLessThan(1_000);
  });
});

describe('重试工具', () => {
  it('parseRetryAfterMs 支持秒与 HTTP 日期，非法值返回 undefined', () => {
    expect(parseRetryAfterMs('2')).toBe(2_000);
    expect(parseRetryAfterMs('0.5')).toBe(500);
    expect(parseRetryAfterMs('not-a-date')).toBeUndefined();
    expect(parseRetryAfterMs(null)).toBeUndefined();
    const nowMs = Date.parse('2026-11-29T00:00:00.000Z');
    expect(parseRetryAfterMs('Sat, 29 Nov 2026 00:00:03 GMT', nowMs)).toBe(3_000);
  });

  it('backoffDelayMs 有上限且带抖动', () => {
    expect(backoffDelayMs(1, () => 0)).toBe(250);
    expect(backoffDelayMs(1, () => 1)).toBe(500);
    expect(backoffDelayMs(20, () => 1)).toBeLessThanOrEqual(8_000);
  });
});
