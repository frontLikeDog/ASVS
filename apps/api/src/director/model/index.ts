import type { ModelPort, ModelRuntimeConfig } from '@asvs/ports';
import { DeterministicTestModel, UnconfiguredModel } from './deterministic-test-model';
import { OpenAiCompatibleModelAdapter } from './openai-compatible-model';

export { DeterministicTestModel, UnconfiguredModel, extractFactsPayload } from './deterministic-test-model';
export {
  OpenAiCompatibleModelAdapter,
  backoffDelayMs,
  parseRetryAfterMs,
} from './openai-compatible-model';

/**
 * The single place that maps configured provider → adapter, so `buildApp`,
 * the verify script and the E2E fixture can never disagree about what
 * `ASVS_DIRECTOR_PROVIDER=unconfigured` means (it always fails closed).
 */
export function createModelPort(config: ModelRuntimeConfig): ModelPort {
  switch (config.provider) {
    case 'openai_compatible':
      return new OpenAiCompatibleModelAdapter({ config });
    case 'deterministic_test':
      return new DeterministicTestModel({ config });
    case 'unconfigured':
    default:
      return new UnconfiguredModel(config);
  }
}
