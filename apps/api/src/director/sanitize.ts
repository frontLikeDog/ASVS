import { scanJsonStrings, scanText } from '../qa/privacy-scanner';

/**
 * Untrusted-text cleaning for the facts envelope (docs/17 §5.2 layer 5–6).
 *
 * Two jobs, both mandatory before any workspace string reaches a model or an
 * audit row:
 *
 *  1. **Neutralise prompt structure.** NFKC-normalise, strip control and
 *     zero-width/bidi characters, collapse whitespace, truncate per field and
 *     escape `<` / `>` so a feature name cannot close our `<facts-…>` envelope
 *     and start a new "system" section.
 *  2. **Strip secrets.** Every string runs through the 5D privacy scanner;
 *     hits are replaced with `[REDACTED:<ruleId>]` and only the rule id plus
 *     the match digest are counted. A secret is never sent to the provider and
 *     never written to SQLite.
 */

/* eslint-disable no-control-regex -- stripping control characters IS the
   security property here: they are invisible prompt-injection carriers. */
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const ZERO_WIDTH = /[\u200B-\u200F\u2060\uFEFF]/g;
const BIDI_OVERRIDES = /[\u202A-\u202E\u2066-\u2069]/g;
/* eslint-enable no-control-regex */
const WHITESPACE = /\s+/g;

export interface SanitizeFieldOptions {
  /** Hard truncation length after normalisation. */
  max: number;
  /** Scan for secrets (default true). Facts and model output: always true. */
  scan?: boolean;
}

export interface SanitizeResult {
  text: string;
  truncated: boolean;
  redacted: number;
  /** Rule ids that fired; never the matched value. */
  redactedRuleIds: string[];
}

function scrub(text: string): string {
  return text
    .normalize('NFKC')
    .replace(CONTROL_CHARS, '')
    .replace(ZERO_WIDTH, '')
    .replace(BIDI_OVERRIDES, '')
    .replace(WHITESPACE, ' ')
    .trim();
}

/**
 * Escapes angle brackets as JSON `\u003c` / `\u003e` escapes. The envelope is
 * embedded in text, so `<`/`>` are what an injection would use to forge a
 * closing tag; escaping them keeps the payload JSON-valid and inert.
 */
function escapeAngleBrackets(text: string): string {
  return text.replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

export function sanitizeField(value: string, options: SanitizeFieldOptions): SanitizeResult {
  const cleaned = scrub(value);
  const truncated = cleaned.length > options.max;
  let text = truncated ? cleaned.slice(0, options.max).trimEnd() : cleaned;
  let redacted = 0;
  const redactedRuleIds: string[] = [];
  if (options.scan !== false) {
    const matches = scanText(text);
    if (matches.length > 0) {
      // Replace from the end so earlier offsets stay valid.
      const ordered = [...matches].sort((a, b) => b.start - a.start);
      for (const match of ordered) {
        text = `${text.slice(0, match.start)}[REDACTED:${match.ruleId}]${text.slice(match.end)}`;
        redacted += 1;
        if (!redactedRuleIds.includes(match.ruleId)) redactedRuleIds.push(match.ruleId);
      }
    }
  }
  return { text: escapeAngleBrackets(text), truncated, redacted, redactedRuleIds };
}

/** Convenience: sanitize and return only the text. */
export function cleanText(value: string, max: number, scan = true): string {
  return sanitizeField(value, { max, scan }).text;
}

export interface SanitizeObjectResult<T> {
  value: T;
  redactedCount: number;
  redactedRuleIds: string[];
  truncatedFields: string[];
}

/**
 * Recursively sanitizes every string leaf of a plain JSON value that is about
 * to be embedded in the prompt. Object keys are left alone: they are ours.
 *
 * `maxByKey` lets each fact field use its own limit; an unknown key falls back
 * to `defaultMax`.
 */
export function sanitizeFactsObject<T>(
  value: T,
  options: {
    defaultMax: number;
    maxByKey?: Record<string, number>;
    maxDepth?: number;
  },
): SanitizeObjectResult<T> {
  let redactedCount = 0;
  const redactedRuleIds: string[] = [];
  const truncatedFields: string[] = [];
  const maxDepth = options.maxDepth ?? 8;

  const walk = (node: unknown, key: string | undefined, path: string, depth: number): unknown => {
    if (depth > maxDepth) return undefined;
    if (typeof node === 'string') {
      const labeled = key ? options.maxByKey?.[key] : undefined;
      const limit = typeof labeled === 'number' ? labeled : options.defaultMax;
      const result = sanitizeField(node, { max: limit });
      redactedCount += result.redacted;
      for (const ruleId of result.redactedRuleIds) {
        if (!redactedRuleIds.includes(ruleId)) redactedRuleIds.push(ruleId);
      }
      if (result.truncated) truncatedFields.push(path);
      return result.text;
    }
    if (Array.isArray(node)) {
      return node.map((entry, index) => walk(entry, key, `${path}[${index}]`, depth + 1));
    }
    if (node && typeof node === 'object') {
      const next: Record<string, unknown> = {};
      for (const [childKey, entry] of Object.entries(node as Record<string, unknown>)) {
        const cleaned = walk(entry, childKey, path ? `${path}.${childKey}` : childKey, depth + 1);
        if (cleaned !== undefined) next[childKey] = cleaned;
      }
      return next;
    }
    return node;
  };

  const sanitized = walk(value, undefined, '', 0) as T;
  return { value: sanitized, redactedCount, redactedRuleIds, truncatedFields };
}

/**
 * Sanitises an already-built facts object. Thin wrapper so `facts.ts` can use
 * the same limits and scanner without importing field-level helpers.
 */
export { sanitizeFactsObject as scrubAndScan };

/**
 * Output-side scan (§5.2 layer 8). Returns the match count and rule ids only;
 * the caller records those and refuses to deliver the output.
 */
export function scanModelOutput(text: string): { hits: number; ruleIds: string[] } {
  const matches = scanText(text);
  const ruleIds: string[] = [];
  for (const match of matches) {
    if (!ruleIds.includes(match.ruleId)) ruleIds.push(match.ruleId);
  }
  return { hits: matches.length, ruleIds };
}

/** Scans a structured draft before it is written to the audit table. */
export function scanDraftForSecrets(value: unknown): { hits: number; paths: string[] } {
  const matches = scanJsonStrings(value);
  return { hits: matches.length, paths: matches.map((match) => match.path) };
}

/**
 * True when `text` contains `needle` after the same normalisation the facts
 * builder applied. Used to detect verbatim restatement of a blocked claim.
 */
export function containsNormalized(haystack: string, needle: string): boolean {
  const target = scrub(needle);
  if (target.length < 8) return false;
  return scrub(haystack).includes(target);
}
