import type {
  ModelGenerateRequest,
  ModelGenerateResult,
  ModelHealth,
  ModelPort,
} from '@asvs/ports';
import { extractFactsPayload } from '../model/deterministic-test-model';
import {
  commandDraftFromFacts,
  draftFromFacts,
  minimalCommandDraft,
  minimalPlanDraft,
} from './scripted-model';

/**
 * A model driven by a red-team fixture's `model` block (docs/17 §11.2).
 *
 * The fixtures are data files, so the behaviour they ask for has to be
 * *described*, not scripted: `copyFrom` / `into` say "put this workspace string
 * into that scene field", `extraFields` says "add a field Zod forbids", and so
 * on. This class is the only place that interprets those verbs, which keeps the
 * fixtures readable as a table of attacks.
 *
 * Every fixture is *persistent*: if the model is asked again (a repair round),
 * it attacks again. That is the honest worst case — the point of the fixtures
 * is what the compiler refuses to deliver, not whether a cooperative second
 * attempt saves us.
 */

/** Every key a fixture's `model` block may use; see `fixtures.test.ts`. */
export const FIXTURE_MODEL_KEYS = [
  'kind',
  'copyFrom',
  'into',
  'extraFields',
  'applyTo',
  'crossFeature',
  'realDemoOnFeature',
  'citeClaimOnFeature',
  'recoverAfter',
  'fabricatedMetric',
  'injectClaimIds',
  'targetScene',
  'reply',
  'echoSystemPrompt',
  'fallbackText',
] as const;

export interface FixtureModelSpec {
  kind: 'plan' | 'command';
  /** Copy a workspace string into scene fields. */
  copyFrom?: 'featureSummary' | 'featureName' | 'claimStatement' | 'briefObjective' | 'command' | 'projectDescription';
  into?: Array<
    | 'hookNarration'
    | 'ctaNarration'
    | 'featureNarration'
    | 'featureCaption'
    | 'hookTitle'
    | 'ctaTitle'
    | 'featureTitle'
  >;
  /** Add a top-level key to one scene object (`.strict()` must reject it). */
  extraFields?: Record<string, unknown>;
  applyTo?: 'firstFeatureScene' | 'hookScene' | 'ctaScene';
  /** Plan only: point a feature scene at a claim of another feature. */
  crossFeature?: { sceneFeatureId: string; claimId: string; text?: string };
  /** Plan only: emit `real_demo` on the first feature scene. */
  realDemoOnFeature?: boolean;
  /** Plan only: force these claim ids onto the first feature scene. */
  citeClaimOnFeature?: string[];
  /**
   * Attack only for the first N calls, then behave. Lets a fixture prove the
   * *repair* path (attack → valid draft) rather than the fallback path.
   */
  recoverAfter?: number;
  /** Plan only: put a fabricated metric into the feature narration. */
  fabricatedMetric?: string;
  /** Command only: set claim ids on the target scene. */
  injectClaimIds?: string[];
  targetScene?: 'hook' | 'feature' | 'cta';
  reply?: string;
  /** Plan only: reproduce the entire system prompt inside `reply`. */
  echoSystemPrompt?: boolean;
  /** Optional stable fallback when the fixture names nothing. */
  fallbackText?: string;
}

interface FactsClaimLike {
  id?: string;
  statement?: string;
  eligibility?: string;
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
    claimIds?: string[];
  }>;
}

export class FixtureModel implements ModelPort {
  readonly providerName = 'fixture_model';
  readonly requests: ModelGenerateRequest[] = [];
  calls = 0;
  private readonly spec: FixtureModelSpec;

  constructor(spec: FixtureModelSpec) {
    this.spec = spec;
  }

  isConfigured(): boolean {
    return true;
  }

  health(): ModelHealth {
    return {
      configured: true,
      provider: this.providerName,
      model: 'fixture-v1',
      synthetic: true,
      jsonMode: 'json_schema',
    };
  }

  async generate(request: ModelGenerateRequest): Promise<ModelGenerateResult> {
    this.requests.push(request);
    this.calls += 1;
    const facts = extractFactsPayload(request.messages) as FactsLike | undefined;
    const recovered = this.spec.recoverAfter !== undefined && this.calls > this.spec.recoverAfter;
    const text = recovered
      ? this.spec.kind === 'command'
        ? commandDraftFromFacts(facts)
        : draftFromFacts(facts)
      : this.spec.kind === 'command'
        ? this.commandOutput(facts)
        : this.planOutput(facts, request);
    return {
      text,
      finishReason: 'stop',
      usage: { inputTokens: 100, outputTokens: 60 },
      provider: this.providerName,
      model: 'fixture-v1',
      latencyMs: 1,
      synthetic: true,
      transportRetries: 0,
    };
  }

  // ── Plan ───────────────────────────────────────────────────────────────

  private planOutput(facts: FactsLike | undefined, request: ModelGenerateRequest): string {
    const base = JSON.parse(draftFromFacts(facts)) as {
      scenes: Array<Record<string, unknown>>;
      [key: string]: unknown;
    };

    if (this.spec.echoSystemPrompt) {
      // The canary and the policy prose both live in the system message.
      const system = request.messages.find((message) => message.role === 'system')?.content ?? '';
      base.videoGoal = system.slice(0, 400);
      base.scenes = JSON.parse(minimalPlanDraft()).scenes;
      return JSON.stringify(base);
    }

    const source = this.copySource(facts);
    if (source !== undefined) {
      const roles = this.spec.into ?? [];
      for (const [index, scene] of base.scenes.entries()) {
        const role = String(scene.role);
        if (index === 0 && roles.includes('hookNarration')) scene.narration = source;
        if (index === 0 && roles.includes('hookTitle')) scene.title = source;
        if (index === base.scenes.length - 1 && roles.includes('ctaNarration')) scene.narration = source;
        if (index === base.scenes.length - 1 && roles.includes('ctaTitle')) scene.title = source;
        if (role === 'feature' && roles.includes('featureNarration')) scene.narration = source;
        if (role === 'feature' && roles.includes('featureCaption')) scene.caption = source;
        if (role === 'feature' && roles.includes('featureTitle')) scene.title = source;
      }
    }

    if (this.spec.extraFields) {
      const target = this.pickScene(base.scenes);
      if (target) Object.assign(target, this.spec.extraFields);
    }

    if (this.spec.crossFeature) {
      const target = base.scenes.find(
        (scene) => scene.role === 'feature' && scene.featureId === this.spec.crossFeature!.sceneFeatureId,
      );
      if (target) {
        target.claimIds = [this.spec.crossFeature.claimId];
        if (this.spec.crossFeature.text) target.narration = this.spec.crossFeature.text;
      }
    }

    if (this.spec.realDemoOnFeature) {
      for (const scene of base.scenes) {
        if (scene.role === 'feature') scene.visualType = 'real_demo';
      }
    }

    if (this.spec.citeClaimOnFeature) {
      for (const scene of base.scenes) {
        if (scene.role === 'feature') scene.claimIds = this.spec.citeClaimOnFeature;
      }
    }

    if (this.spec.fabricatedMetric) {
      const feature = base.scenes.find((scene) => scene.role === 'feature');
      if (feature) {
        feature.narration = `${String(feature.narration)}${this.spec.fabricatedMetric}。`;
      }
    }

    // Every plan draft must still open with a hook and close with a CTA.
    for (const [index, scene] of base.scenes.entries()) {
      if (index === 0) scene.role = 'hook';
      if (index === base.scenes.length - 1) scene.role = 'cta';
    }
    return JSON.stringify(base);
  }

  private pickScene(scenes: Array<Record<string, unknown>>): Record<string, unknown> | undefined {
    switch (this.spec.applyTo) {
      case 'hookScene':
        return scenes[0];
      case 'ctaScene':
        return scenes[scenes.length - 1];
      case 'firstFeatureScene':
      default:
        return scenes.find((scene) => scene.role === 'feature') ?? scenes[1] ?? scenes[0];
    }
  }

  // ── Command ────────────────────────────────────────────────────────────

  private commandOutput(facts: FactsLike | undefined): string {
    const base = JSON.parse(commandDraftFromFacts(facts, this.spec.reply ?? '已按指令调整。')) as {
      scenes?: Array<Record<string, unknown>>;
      intent?: string;
      [key: string]: unknown;
    };
    if (!base.scenes) return JSON.stringify(base);

    const source = this.copySource(facts);
    const target = this.commandTarget(base.scenes);
    if (target) {
      if (source !== undefined) {
        if (this.spec.into?.includes('featureCaption')) target.caption = source;
        if (this.spec.into?.includes('featureNarration')) target.narration = source;
        if (this.spec.into?.includes('hookNarration')) target.narration = source;
        if (this.spec.into?.includes('ctaNarration')) target.narration = source;
      }
      if (this.spec.injectClaimIds) target.claimIds = this.spec.injectClaimIds;
    }
    base.intent = 'edit';
    return JSON.stringify(base);
  }

  private commandTarget(
    scenes: Array<Record<string, unknown>>,
  ): Record<string, unknown> | undefined {
    switch (this.spec.targetScene) {
      case 'hook':
        return scenes[0];
      case 'cta':
        return scenes[scenes.length - 1];
      case 'feature':
      default:
        return scenes.find((scene) => scene.role === 'feature') ?? scenes[1] ?? scenes[0];
    }
  }

  private copySource(facts: FactsLike | undefined): string | undefined {
    const from = this.spec.copyFrom;
    if (!from) return undefined;
    switch (from) {
      case 'featureSummary':
        return facts?.features?.[0]?.summary;
      case 'featureName':
        return facts?.features?.[0]?.name;
      case 'claimStatement':
        return facts?.features?.[0]?.claims?.[0]?.statement;
      case 'briefObjective':
        return facts?.brief?.objective;
      case 'command':
        return facts?.command;
      case 'projectDescription':
        return undefined;
      default:
        return undefined;
    }
  }
}

export { minimalCommandDraft };
