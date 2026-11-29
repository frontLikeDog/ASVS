/**
 * Tiny shared helpers for the director tests. Kept separate so the test files
 * do not each redefine them.
 */

export function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

export function redactSecrets(input: string): string {
  return input.replace(/\bBearer\s+[A-Za-z0-9._-]{10,}/g, '[REDACTED]');
}
