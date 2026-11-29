import type { ModelUsage } from '@asvs/ports';
import type { DirectorRuntimeConfig } from './types';

/**
 * Cost and budget policy (docs/17 §8.2).
 *
 * `cost_micro_usd` is the sum over **every** attempt (repairs cost money too),
 * in micro-USD, rounded once. A single attempt without provider-reported usage
 * makes the whole generation `unknown`: we never estimate a number and present
 * it as metered.
 */

export type CostStatus = 'metered' | 'unknown' | 'not_billed';

export interface AttemptUsage {
  usage?: ModelUsage;
  synthetic: boolean;
}

export interface CostResult {
  costMicroUsd?: number;
  costStatus: CostStatus;
  inputTokens?: number;
  outputTokens?: number;
}

export function pricesConfigured(config: DirectorRuntimeConfig): boolean {
  return (
    typeof config.priceInputPerMTok === 'number' && typeof config.priceOutputPerMTok === 'number'
  );
}

export function computeCost(attempts: AttemptUsage[], config: DirectorRuntimeConfig): CostResult {
  if (attempts.length === 0) return { costStatus: 'not_billed' };

  // Token totals are always recorded when the provider reported them — they are
  // useful regardless of whether a price exists to turn them into money.
  const withUsage = attempts.filter((attempt) => attempt.usage !== undefined);
  const tokens =
    withUsage.length === 0
      ? {}
      : {
          inputTokens: withUsage.reduce((sum, attempt) => sum + attempt.usage!.inputTokens, 0),
          outputTokens: withUsage.reduce((sum, attempt) => sum + attempt.usage!.outputTokens, 0),
        };

  if (attempts.some((attempt) => attempt.synthetic)) {
    // A generation that touched the test model is never billed, even if a real
    // attempt mixed in — reporting a cost for it would be a lie either way.
    return { costStatus: 'not_billed', ...tokens };
  }
  if (!pricesConfigured(config)) return { costStatus: 'unknown', ...tokens };
  if (attempts.some((attempt) => !attempt.usage)) return { costStatus: 'unknown', ...tokens };

  let microUsd = 0;
  for (const attempt of attempts) {
    const usage = attempt.usage!;
    microUsd +=
      usage.inputTokens * config.priceInputPerMTok! + usage.outputTokens * config.priceOutputPerMTok!;
  }
  // price is USD per million tokens; tokens × USD/MTok = micro-USD exactly.
  return {
    costMicroUsd: Math.round(microUsd),
    costStatus: 'metered',
    ...tokens,
  };
}

/**
 * Worst-case estimate before any call (docs/17 §8.2 precheck). Chars→tokens is
 * a deliberate over-estimate: a conservative ceiling is the point of a budget.
 */
export function estimateRequestCostMicroUsd(input: {
  envelopeChars: number;
  maxRepairs: number;
  config: DirectorRuntimeConfig;
}): number | null {
  if (!pricesConfigured(input.config)) return null;
  const calls = 1 + input.maxRepairs;
  const estimatedInputTokens = Math.ceil(input.envelopeChars / 2) * calls;
  const estimatedOutputTokens = input.config.model.maxOutputTokens * calls;
  return Math.round(
    estimatedInputTokens * input.config.priceInputPerMTok! +
      estimatedOutputTokens * input.config.priceOutputPerMTok!,
  );
}

export interface BudgetDecision {
  allowed: boolean;
  reason?: 'per_request' | 'daily';
  estimateMicroUsd: number | null;
  spentTodayMicroUsd: number;
}

export function evaluateBudget(input: {
  estimateMicroUsd: number | null;
  spentTodayMicroUsd: number;
  config: DirectorRuntimeConfig;
}): BudgetDecision {
  const { config } = input;
  if (input.estimateMicroUsd === null) {
    // No prices configured → nothing to enforce. `/v1/health` reports
    // `budgetEnforced: false` so this is visible, not silent.
    return {
      allowed: true,
      estimateMicroUsd: null,
      spentTodayMicroUsd: input.spentTodayMicroUsd,
    };
  }
  const perRequestCap = config.maxCostUsdPerRequest * 1_000_000;
  if (input.estimateMicroUsd > perRequestCap) {
    return {
      allowed: false,
      reason: 'per_request',
      estimateMicroUsd: input.estimateMicroUsd,
      spentTodayMicroUsd: input.spentTodayMicroUsd,
    };
  }
  const dailyCap = config.dailyBudgetUsd * 1_000_000;
  if (input.spentTodayMicroUsd + input.estimateMicroUsd > dailyCap) {
    return {
      allowed: false,
      reason: 'daily',
      estimateMicroUsd: input.estimateMicroUsd,
      spentTodayMicroUsd: input.spentTodayMicroUsd,
    };
  }
  return {
    allowed: true,
    estimateMicroUsd: input.estimateMicroUsd,
    spentTodayMicroUsd: input.spentTodayMicroUsd,
  };
}

export function microUsdToUsd(value: number): number {
  return Math.round(value) / 1_000_000;
}
