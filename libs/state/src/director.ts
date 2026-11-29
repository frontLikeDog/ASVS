import type { DirectorClientPort } from '@asvs/ports';
import { useWorkspaceSyncStore } from './workspace-sync-store';

let overrideClient: DirectorClientPort | null = null;
const cachedClients = new Map<string, DirectorClientPort>();

/**
 * Lazy-loads `@asvs/adapters-http` so the director client, its Zod schemas and
 * `@asvs/domain/director` stay out of the initial browser chunk
 * (`bundle-budget.json`, docs/17 §2.2 red line 1). Mirrors
 * `orchestration.ts` / `github-knowledge.ts`: an override wins, otherwise one
 * cached HTTP client per base URL.
 */
export async function getDirectorClient(baseUrl?: string): Promise<DirectorClientPort> {
  if (overrideClient) return overrideClient;
  const resolved =
    (baseUrl ?? useWorkspaceSyncStore.getState().config.baseUrl ?? '/api').trim() || '/api';
  let client = cachedClients.get(resolved);
  if (!client) {
    const { HttpDirectorClient } = await import('@asvs/adapters-http');
    // docs/17 §10.1: the wizard waits at most 90 s for a plan; a shorter
    // client timeout would abort a request the server is still working on.
    client = new HttpDirectorClient({ baseUrl: resolved, timeoutMs: 90_000 });
    cachedClients.set(resolved, client);
  }
  return client;
}

export function configureDirectorClient(client: DirectorClientPort): void {
  overrideClient = client;
}

export function resetDirectorClient(): void {
  overrideClient = null;
  cachedClients.clear();
}

/**
 * Idempotency key for one user intent. Reusing it across a retry of the same
 * click is what makes the server answer byte-identically without a second
 * model call (and a second bill); a *new* intent must get a new key.
 */
export function buildDirectorIdempotencyKey(kind: 'plan' | 'command', seed: string): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `dir-${kind}-${seed}-${Date.now().toString(36)}-${random}`.slice(0, 200);
}
