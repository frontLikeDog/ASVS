export * from './canonical';
export * from './schemas';
export * from './workspace';
export * from './render';
export * from './narration';
export * from './srt';
export * from './capture';
export * from './demo-planner';
export * from './timeline';
export * from './format';
export * from './production';
export * from './defaults';
export * from './contracts';
export * from './serialization';
export * from './github';
export * from './knowledge';
export * from './pr-discovery';
export * from './knowledge-projection';
export * from './orchestration';
export * from './qa';
/**
 * Step 5E · `./director` is deliberately **not** in this barrel.
 *
 * `export *` is eager: any browser chunk that imports a single domain symbol
 * would evaluate the whole director contract, and red line 1 keeps it out of
 * the initial bundle (the literal `asvs.director-draft` is asserted by
 * `scripts/check-bundle-budget.mjs`). Import it by subpath instead:
 *
 *   import type { DirectorDraftV1 } from '@asvs/domain/director';
 */
