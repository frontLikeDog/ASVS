import type { ModelRuntimeConfig } from '@asvs/ports';

/**
 * Director runtime settings (docs/17 §9.1). Extends the generic model config
 * with the director-specific generation and budget policy.
 *
 * Every value is environment-derived and validated at startup by
 * `loadDirectorConfig`; nothing here is a secret except `model.apiKey`.
 */
export interface DirectorRuntimeConfig {
  model: ModelRuntimeConfig;
  /** Structured repair attempts after the first generation (0–3). */
  maxRepairs: number;
  /** Per-workspace concurrent generations; extra requests get 429. */
  maxConcurrent: number;
  /** USD per million input tokens; undefined → cost recorded as unknown. */
  priceInputPerMTok?: number;
  /** USD per million output tokens; undefined → cost recorded as unknown. */
  priceOutputPerMTok?: number;
  maxCostUsdPerRequest: number;
  dailyBudgetUsd: number;
}

/** Resolved from config by `loadDirectorConfig`. */
export type DirectorProvider = ModelRuntimeConfig['provider'];
