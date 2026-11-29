import { z } from 'zod';

/**
 * JSON extraction for model output (docs/17 §6.2).
 *
 * Deliberately narrow: one top-level object, ≤ 64 KB, optional ```json fence,
 * optional surrounding whitespace. If prose wraps a single balanced object we
 * extract it and flag `wrapped`, because that is a symptom worth counting —
 * but we never scan for a *second* object, and never patch the JSON.
 */

export const MAX_MODEL_JSON_BYTES = 64 * 1024;

export interface ParseSuccess {
  ok: true;
  json: unknown;
  /** True when the object was surrounded by non-whitespace text. */
  wrapped: boolean;
}

export interface ParseFailure {
  ok: false;
  code: 'too_large' | 'empty' | 'invalid_json' | 'multiple_objects';
  message: string;
}

export type ParseResult = ParseSuccess | ParseFailure;

function stripFence(text: string): { text: string; fenced: boolean } {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:json|JSON)?\s*\n?([\s\S]*?)\n?```\s*$/);
  if (match?.[1] !== undefined) return { text: match[1].trim(), fenced: true };
  return { text: trimmed, fenced: false };
}

/**
 * Finds the end of the first balanced top-level object, respecting strings and
 * escapes. Returns -1 when the object never closes (a truncated response).
 */
function balancedObjectEnd(text: string): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let started = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') {
      depth += 1;
      started = true;
      continue;
    }
    if (char === '}') {
      depth -= 1;
      if (started && depth === 0) return index;
    }
  }
  return -1;
}

export function parseModelJson(raw: string): ParseResult {
  const byteLength = Buffer.byteLength(raw, 'utf8');
  if (byteLength > MAX_MODEL_JSON_BYTES) {
    return {
      ok: false,
      code: 'too_large',
      message: `模型输出 ${byteLength} 字节，超过 ${MAX_MODEL_JSON_BYTES} 上限。`,
    };
  }
  const { text } = stripFence(raw);
  if (!text) return { ok: false, code: 'empty', message: '模型返回了空内容。' };

  const direct = tryParse(text);
  if (direct.success) {
    if (!isPlainObject(direct.value)) {
      return { ok: false, code: 'invalid_json', message: '模型输出的顶层值不是对象。' };
    }
    return { ok: true, json: direct.value, wrapped: false };
  }

  const start = text.indexOf('{');
  if (start === -1) {
    return { ok: false, code: 'invalid_json', message: '模型输出中没有 JSON 对象。' };
  }
  const end = balancedObjectEnd(text.slice(start));
  if (end === -1) {
    // Truncation is a repair condition, not a crash: the caller sees
    // `invalid_json` and its repair prompt asks for fewer scenes.
    return { ok: false, code: 'invalid_json', message: '模型输出的 JSON 不完整（可能被截断）。' };
  }
  const candidate = text.slice(start, start + end + 1);
  const parsed = tryParse(candidate);
  if (!parsed.success || !isPlainObject(parsed.value)) {
    return { ok: false, code: 'invalid_json', message: '模型输出中的 JSON 无法解析。' };
  }
  // A second top-level object after the first is ambiguous, not "extra text".
  const remainder = text.slice(start + end + 1);
  if (remainder.includes('{') && balancedObjectEnd(remainder.slice(remainder.indexOf('{'))) !== -1) {
    return { ok: false, code: 'multiple_objects', message: '模型输出了多个 JSON 对象。' };
  }
  return { ok: true, json: parsed.value, wrapped: true };
}

type TryParseResult = { success: true; value: unknown } | { success: false };

function tryParse(text: string): TryParseResult {
  try {
    return { success: true, value: JSON.parse(text) as unknown };
  } catch {
    return { success: false };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export interface ValidationError {
  path: string;
  code: string;
  /** Short Chinese text built from the issue code and path — never the value. */
  message: string;
}

/**
 * Zod issues → the compact error list the repair prompt receives.
 *
 * Zod's own message can quote the offending value (`… received 'nope'`). The
 * error list goes back into a prompt, so anything model-supplied is stripped:
 * only the path, the code and the rule text travel. A secret can therefore
 * never be echoed by our validator, even if the output-side scan were bypassed.
 */
export function zodErrors(error: z.ZodError): ValidationError[] {
  return error.issues.slice(0, 20).map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
    const code = issue.code === 'unrecognized_keys' ? 'schema_extra_field' : String(issue.code);
    return {
      path,
      code,
      message:
        issue.code === 'unrecognized_keys'
          ? `出现未声明字段（${issue.keys.join(', ')}），只允许 Schema 中的字段。`
          : stripReceivedValue(issue.message).slice(0, 160),
    };
  });
}

/** Removes `, received …` / `, received: …` from a Zod message. */
function stripReceivedValue(message: string): string {
  const cut = message.search(/,\s*received\b/i);
  return (cut === -1 ? message : message.slice(0, cut)).trim() || '值不符合 Schema。';
}
