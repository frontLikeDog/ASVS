export * from './studio-store';
export * from './ui-store';
export * from './services';
export * from './workspace-sync-store';
export * from './github-knowledge';
export * from './github-knowledge-actions';
export * from './orchestration';

/**
 * The Step 5E modules (`./director`, `./director-actions`, `./director-source`)
 * are deliberately **not** re-exported here. Any of them re-exported from this
 * barrel would ride along on every `import { useStudioStore } from '@asvs/state'`
 * — that is exactly how the director contract reached the initial bundle and
 * tripped the `asvs.director-draft` guard. Callers import them by module path
 * (`@asvs/state/director`, …, `@asvs/state/director-source`), which Vite emits
 * as their own lazy chunks.
 */
