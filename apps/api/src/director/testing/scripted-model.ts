import type {
  ModelGenerateRequest,
  ModelGenerateResult,
  ModelHealth,
  ModelPort,
  ModelRuntimeConfig,
} from '@asvs/ports';
import { ModelProviderError } from '@asvs/ports';
import { extractFactsPayload } from '../model/deterministic-test-model';

/**
 * Test double for the 5E director (docs/17 §9.3).
 *
 * Returns scripted outputs by call index and records every request it saw, so
 * a test can assert *what was sent* — e.g. that a secret was redacted before
 * leaving the process, or that a nonce was present. It also lets the verify
 * script drive every failure edge (invalid JSON, 401, timeout, …) without a
 * network.
 *
 * When the script runs out it derives a *legal* draft from the facts envelope
 * it was sent, exactly like the deterministic test model. A hardcoded draft
 * would reference ids the workspace does not contain, which makes every test
 * accidentally exercise the `unknown_feature` blocker instead of its subject.
 */

interface FactsClaimLike {
  id?: string;
  allowedPhrasing?: string;
}

interface FactsFeatureLike {
  id?: string;
  name?: string;
  summary?: string;
  claims?: FactsClaimLike[];
}

interface FactsLike {
  task?: string;
  command?: string;
  brief?: { objective?: string; audience?: string; cta?: string; durationSec?: number };
  features?: FactsFeatureLike[];
  currentScenes?: Array<{
    id?: string;
    title?: string;
    intent?: string;
    narration?: string;
    caption?: string;
    visualType?: string;
    durationSec?: number;
    featureId?: string;
  }>;
}

function shorten(text: string, max: number): string {
  const clean = text.trim().replace(/\s+/g, ' ');
  return clean.length <= max ? clean : clean.slice(0, max);
}

/** A draft that only cites ids present in the envelope. */
export function draftFromFacts(facts: FactsLike | undefined): string {
  if (!facts) return minimalPlanDraft();
  const features = (facts.features ?? []).filter((feature) => feature.id);
  const scenes: Array<Record<string, unknown>> = [
    {
      ref: 's1',
      role: 'hook',
      claimIds: [],
      visualType: 'title',
      title: shorten(facts.brief?.objective ?? '本期更新', 30),
      intent: '建立注意力',
      narration: `${shorten(facts.brief?.audience ?? '团队', 20)}，这次更新值得你花一点时间。`,
      caption: shorten(facts.brief?.objective ?? '本期更新', 20),
      durationSec: 5,
    },
  ];
  for (const [index, feature] of features.slice(0, 6).entries()) {
    const claim = feature.claims?.find((item) => item.id && item.allowedPhrasing === 'may_state_as_available');
    const name = shorten(feature.name ?? `功能 ${index + 1}`, 30);
    scenes.push({
      ref: `s${scenes.length + 1}`,
      role: 'feature',
      featureId: feature.id,
      claimIds: claim?.id ? [claim.id] : [],
      visualType: 'motion',
      title: name,
      intent: `展示功能：${name}`,
      narration: `${shorten(feature.summary ?? name, 60)}。`,
      caption: shorten(feature.summary ?? name, 30),
      durationSec: 6,
    });
  }
  scenes.push({
    ref: `s${scenes.length + 1}`,
    role: 'cta',
    claimIds: [],
    visualType: 'cta',
    title: shorten(facts.brief?.cta || '现在就开始', 20),
    intent: '收束叙事',
    narration: `${shorten(facts.brief?.cta || '现在就开始', 20)}。`,
    caption: shorten(facts.brief?.cta || '现在就开始', 20),
    durationSec: 4,
  });
  // The draft contract requires 3–12 scenes and a hook/cta on each end.
  while (scenes.length < 3) {
    scenes.splice(scenes.length - 1, 0, {
      ref: `s${scenes.length}`,
      role: 'feature',
      featureId: features[0]?.id ?? 'feat_missing',
      claimIds: [],
      visualType: 'motion',
      title: '补充说明',
      intent: '补充说明',
      narration: '补充一个细节。',
      caption: '补充',
      durationSec: 5,
    });
  }
  scenes.forEach((scene, index) => {
    scene.ref = `s${index + 1}`;
  });
  return JSON.stringify({
    schemaVersion: '1',
    kind: 'asvs.director-draft',
    videoGoal: shorten(facts.brief?.objective ?? '介绍产品更新', 120),
    audience: shorten(facts.brief?.audience ?? '产品团队', 60),
    scenes,
    openQuestions: [],
  });
}

/**
 * A command draft that echoes the current scenes back.
 *
 * Scenes that carry a `featureId` must keep citing a claim of that feature —
 * a `feature` / `step` scene without claims would be valid, but a scene that
 * cites a *foreign* claim is not, and dropping the ids on an existing scene
 * would silently unlink it from its evidence. The draft therefore carries the
 * first claim of the same feature.
 */
export function commandDraftFromFacts(facts: FactsLike | undefined, reply = '已按指令调整。'): string {
  const current = facts?.currentScenes ?? [];
  if (current.length === 0) return minimalCommandDraft({ reply });
  // A question is answered, never compiled: no scene list, no brief patch.
  if (facts?.command && /[?？]/.test(facts.command)) {
    return minimalCommandDraft({ intent: 'question', reply: '这是关于当前脚本的问题，我只回答不修改。' });
  }
  const claimsByFeature = new Map<string, string[]>();
  for (const feature of facts?.features ?? []) {
    if (!feature.id) continue;
    claimsByFeature.set(
      feature.id,
      (feature.claims ?? []).map((item) => item.id).filter((id): id is string => Boolean(id)),
    );
  }
  const scenes = current.map((scene, index) => ({
    ref: `s${index + 1}`,
    ...(scene.id ? { existingSceneId: scene.id } : {}),
    role: index === 0 ? 'hook' : index === current.length - 1 ? 'cta' : 'feature',
    ...(scene.featureId && index !== 0 && index !== current.length - 1
      ? { featureId: scene.featureId }
      : {}),
    claimIds:
      scene.featureId && index !== 0 && index !== current.length - 1
        ? (claimsByFeature.get(scene.featureId) ?? []).slice(0, 2)
        : [],
    visualType: scene.visualType ?? 'motion',
    title: shorten(scene.title ?? `镜头 ${index + 1}`, 30),
    intent: shorten(scene.intent ?? '保留原有叙事', 40),
    narration: shorten(scene.narration ?? '保留原有旁白', 120),
    caption: shorten(scene.caption ?? '保留原有字幕', 40),
    durationSec: scene.durationSec ?? 5,
  }));
  return JSON.stringify({
    schemaVersion: '1',
    kind: 'asvs.director-draft',
    intent: 'edit',
    reply,
    scenes,
    openQuestions: [],
  });
}

export type ScriptedStep =
  | { text: string; finishReason?: ModelGenerateResult['finishReason'] }
  | { error: ModelProviderError };

export interface ScriptedModelOptions {
  config?: Partial<ModelRuntimeConfig>;
  /** 1-based call index → behaviour. Missing index → a legal plan draft. */
  script?: ScriptedStep[];
  /** Used when the script runs out; defaults to a minimal valid plan draft. */
  defaultStep?: ScriptedStep;
  now?: () => number;
}

export function minimalPlanDraft(scenes: Array<Record<string, unknown>> = []): string {
  return JSON.stringify({
    schemaVersion: '1',
    kind: 'asvs.director-draft',
    videoGoal: '介绍产品更新',
    audience: '产品团队',
    scenes:
      scenes.length > 0
        ? scenes
        : [
            {
              ref: 's1',
              role: 'hook',
              claimIds: [],
              visualType: 'title',
              title: '这次更新',
              intent: '建立注意力',
              narration: '这次更新，值得你花一点时间。',
              caption: '这次更新',
              durationSec: 5,
            },
            {
              ref: 's2',
              role: 'feature',
              featureId: 'feat_demo',
              claimIds: ['claim_demo'],
              visualType: 'motion',
              title: '核心功能',
              intent: '展示功能',
              narration: '核心功能让你更快完成工作。',
              caption: '核心功能',
              durationSec: 8,
            },
            {
              ref: 's3',
              role: 'cta',
              claimIds: [],
              visualType: 'cta',
              title: '现在就开始',
              intent: '收束叙事',
              narration: '现在就开始。',
              caption: '现在就开始',
              durationSec: 4,
            },
          ],
    openQuestions: [],
  });
}

export function minimalCommandDraft(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: '1',
    kind: 'asvs.director-draft',
    intent: 'question',
    reply: '这是一个问题，我只回答而不修改工程。',
    openQuestions: [],
    ...overrides,
  });
}

export class ScriptedModel implements ModelPort {
  readonly providerName = 'scripted_model';
  readonly requests: ModelGenerateRequest[] = [];
  private calls = 0;
  private readonly script: ScriptedStep[];
  private readonly defaultStep?: ScriptedStep;
  private readonly config: ModelRuntimeConfig;
  private readonly now: () => number;

  constructor(options: ScriptedModelOptions = {}) {
    this.script = options.script ? [...options.script] : [];
    this.defaultStep = options.defaultStep;
    this.now = options.now ?? Date.now;
    this.config = {
      provider: 'deterministic_test',
      model: 'scripted-v1',
      jsonMode: 'json_schema',
      timeoutMs: 1_000,
      maxRetries: 0,
      temperature: 0,
      maxOutputTokens: 2_000,
      ...options.config,
    };
  }

  isConfigured(): boolean {
    return this.config.provider !== 'unconfigured';
  }

  health(): ModelHealth {
    return {
      configured: this.isConfigured(),
      provider: this.providerName,
      model: this.config.model,
      synthetic: true,
      jsonMode: this.config.jsonMode,
    };
  }

  get callCount(): number {
    return this.calls;
  }

  async generate(request: ModelGenerateRequest): Promise<ModelGenerateResult> {
    this.requests.push(request);
    this.calls += 1;
    // A script is exhausted by the first default request, so a test that says
    // "every call is invalid" really gets invalid output on every call.
    const step = this.script.length > 0 ? this.script.shift() : this.defaultStep;
    if (!step) {
      const facts = extractFactsPayload(request.messages) as FactsLike | undefined;
      const isCommand = facts?.task === 'command' || request.promptId === 'director.command';
      const text = isCommand ? commandDraftFromFacts(facts) : draftFromFacts(facts);
      return this.result(text);
    }
    if ('error' in step) throw step.error;
    return this.result(step.text, step.finishReason ?? 'stop');
  }

  private result(text: string, finishReason: ModelGenerateResult['finishReason'] = 'stop'): ModelGenerateResult {
    const startedAt = this.now();
    return {
      text,
      finishReason,
      usage: { inputTokens: 120, outputTokens: 80 },
      provider: this.providerName,
      model: this.config.model,
      latencyMs: Math.max(0, this.now() - startedAt),
      // `deterministic_test` runs are never billed; a test may switch the
      // config to a priced provider to assert the `metered` / `unknown` paths.
      synthetic: this.config.provider === 'deterministic_test',
      transportRetries: 0,
    };
  }
}

/** Convenience for a model that must never be called (budget / 503 tests). */
export class ForbiddenModel implements ModelPort {
  readonly providerName = 'forbidden_model';
  calls = 0;

  isConfigured(): boolean {
    return true;
  }

  health(): ModelHealth {
    return {
      configured: true,
      provider: 'forbidden_model',
      model: 'never',
      synthetic: true,
      jsonMode: 'json_schema',
    };
  }

  async generate(): Promise<never> {
    this.calls += 1;
    throw new Error('ForbiddenModel.generate must not be called');
  }
}
