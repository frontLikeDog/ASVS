import type { DirectorMessage } from '@asvs/domain';

/**
 * docs/17 §10.2 · the source badge for one assistant message.
 *
 * `DirectorMessage` itself comes from the domain barrel on purpose: it is
 * declared in `libs/domain/src/schemas.ts` and already ships in the initial
 * bundle as part of `videoProjectSchema`. Only the director *contract*
 * (`director.ts`) is kept off the barrel, because `export *` is eager and
 * would drag it into every chunk that imports any domain symbol at all.
 *
 * This module is a leaf: it imports a type and nothing else, so re-exporting
 * it from `@asvs/state` costs no runtime weight.
 */
export function directorSourceLabel(message: DirectorMessage): string | null {
  const generation = message.generation;
  if (!generation) return null;
  switch (generation.source) {
    case 'ai':
      return `真实 AI${generation.model ? ` · ${generation.model}` : ''}${generation.promptVersion ? ` · prompt ${generation.promptVersion}` : ''}`;
    case 'ai_test':
      return '测试模型（非真实 AI）';
    case 'rules_fallback':
      return '规则草案 · AI 未通过校验，需人工确认';
    case 'rules':
    default:
      return '规则草案';
  }
}
