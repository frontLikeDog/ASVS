import type {
  ModelGenerateRequest,
  ModelGenerateResult,
  ModelHealth,
  ModelPort,
  ModelRuntimeConfig,
} from '@asvs/ports';
import { ModelProviderError } from '@asvs/ports';

/**
 * Offline deterministic "model" for local development and E2E (Step 5E).
 *
 * It is **not** an AI: it derives a schema-valid draft from the facts envelope
 * it receives and labels every result `synthetic: true`, so the UI can say
 * "测试模型（非真实 AI）" instead of implying a model ran. Usage numbers are a
 * deterministic function of the prompt size and are billed `not_billed`.
 *
 * Keeping this adapter honest matters more than its output quality: any test
 * that passes against it proves the pipeline, never the model.
 */

export interface DeterministicTestModelOptions {
  config: ModelRuntimeConfig;
  /**
   * Optional scripted outputs keyed by call index (1-based). When present they
   * win over the derived draft — this is how `pnpm director:verify` drives the
   * repair / fallback paths without a network.
   */
  script?: string[];
  /** Deterministic clock injection for `latencyMs`. */
  now?: () => number;
}

/** Extracts the `<facts-…>{json}</facts-…>` envelope the director sends. */
export function extractFactsPayload(messages: ModelGenerateRequest['messages']): unknown | undefined {
  for (const message of messages) {
    const match = message.content.match(/<facts-[0-9a-f]+>([\s\S]*?)<\/facts-[0-9a-f]+>/);
    if (match?.[1]) {
      try {
        return JSON.parse(match[1]) as unknown;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

interface FactsClaimLike {
  id?: string;
  statement?: string;
  allowedPhrasing?: string;
}

interface FactsFeatureLike {
  id?: string;
  name?: string;
  summary?: string;
  demoRouteAvailable?: boolean;
  claims?: FactsClaimLike[];
}

interface FactsLike {
  task?: string;
  brief?: {
    objective?: string;
    audience?: string;
    cta?: string;
    durationSec?: number;
    language?: string;
    featureIds?: string[];
  };
  features?: FactsFeatureLike[];
  currentScenes?: Array<{ id?: string; title?: string; narration?: string; caption?: string; visualType?: string }>;
}

function truncate(text: string, max: number): string {
  const clean = text.trim().replace(/\s+/g, ' ');
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(1, max - 1))}…`;
}

function safeClaim(feature: FactsFeatureLike | undefined): {
  claimId?: string;
  mayClaim: boolean;
} {
  const claim = feature?.claims?.[0];
  if (!claim?.id) return { mayClaim: false };
  return { claimId: claim.id, mayClaim: claim.allowedPhrasing === 'may_state_as_available' };
}

function planDraft(facts: FactsLike): unknown {
  const features = (facts.features ?? []).filter((feature) => feature.id);
  const objective = truncate(facts.brief?.objective ?? '介绍产品更新', 60);
  const audience = truncate(facts.brief?.audience ?? '产品团队', 40);
  const targets = features.length > 0 ? features.slice(0, 6) : [];
  const scenes: unknown[] = [
    {
      ref: 's1',
      role: 'hook',
      claimIds: [],
      visualType: 'title',
      title: truncate(objective, 30),
      intent: '建立注意力并提出本期视频的核心问题',
      narration: `${audience}，这次更新值得你花一点时间。`,
      caption: truncate(objective, 30),
      durationSec: 5,
    },
  ];
  targets.forEach((feature, index) => {
    const { claimId, mayClaim } = safeClaim(feature);
    const name = truncate(feature.name ?? `功能 ${index + 1}`, 30);
    const summary = truncate(feature.summary ?? name, 90);
    scenes.push({
      ref: `s${index + 2}`,
      role: 'feature',
      featureId: feature.id,
      claimIds: claimId ? [claimId] : [],
      visualType: mayClaim && feature.demoRouteAvailable ? 'real_demo' : 'motion',
      title: name,
      intent: `展示功能：${name}`,
      narration: mayClaim ? summary : `${summary}（待验证能力，以实际环境为准）`,
      caption: mayClaim ? truncate(summary, 30) : truncate(`${summary}（待验证能力）`, 40),
      durationSec: 8,
    });
  });
  scenes.push({
    ref: `s${scenes.length + 1}`,
    role: 'cta',
    claimIds: [],
    visualType: 'cta',
    title: truncate(facts.brief?.cta || '现在就开始', 30),
    intent: '收束叙事并给出行动号召',
    narration: `${truncate(facts.brief?.cta || '现在就开始', 40)}。`,
    caption: truncate(facts.brief?.cta || '现在就开始', 30),
    durationSec: 4,
  });
  return {
    schemaVersion: '1',
    kind: 'asvs.director-draft',
    videoGoal: truncate(objective, 160),
    audience,
    scenes,
    openQuestions: [],
  };
}

function commandDraft(facts: FactsLike & { command?: string; strictMode?: string }): unknown {
  const command = truncate(facts.command ?? '调整脚本', 120);
  const current = facts.currentScenes ?? [];
  const durationMatch = command.match(/(\d{1,3})\s*秒/);
  if (durationMatch?.[1] && /缩短|延长|时长|秒/.test(command)) {
    return {
      schemaVersion: '1',
      kind: 'asvs.director-draft',
      intent: 'duration',
      reply: `已把目标时长调整为 ${Number(durationMatch[1])} 秒。`,
      briefPatch: { durationSec: Number(durationMatch[1]) },
      openQuestions: [],
    };
  }
  if (/删除|去掉/.test(command) && /第\s*(\d+)/.test(command)) {
    const match = command.match(/第\s*(\d+)\s*(?:个)?/);
    const index = Number(match?.[1] ?? 0) - 1;
    const keep = current.filter((_scene, sceneIndex) => sceneIndex !== index);
    if (keep.length >= 3) {
      const scenes = keep.map((scene, sceneIndex) => ({
        ref: `s${sceneIndex + 1}`,
        existingSceneId: scene.id,
        role: sceneIndex === 0 ? 'hook' : sceneIndex === keep.length - 1 ? 'cta' : 'feature',
        claimIds: [],
        visualType: scene.visualType ?? 'motion',
        title: truncate(scene.title ?? `镜头 ${sceneIndex + 1}`, 30),
        intent: '保留原有叙事',
        narration: truncate(scene.narration ?? '保留原有旁白', 120),
        caption: truncate(scene.caption ?? '保留原有字幕', 40),
        durationSec: 6,
      }));
      return {
        schemaVersion: '1',
        kind: 'asvs.director-draft',
        intent: 'delete',
        reply: '已删除指定镜头并重排剩余镜头。',
        scenes,
        openQuestions: [],
      };
    }
  }
  const scenes = current.map((scene, sceneIndex) => ({
    ref: `s${sceneIndex + 1}`,
    existingSceneId: scene.id,
    role: sceneIndex === 0 ? 'hook' : sceneIndex === current.length - 1 ? 'cta' : 'feature',
    claimIds: [],
    visualType: scene.visualType ?? 'motion',
    title: truncate(scene.title ?? `镜头 ${sceneIndex + 1}`, 30),
    intent: '按指令调整',
    narration: truncate(scene.narration ?? '按指令调整旁白', 120),
    caption: truncate(scene.caption ?? '按指令调整', 40),
    durationSec: 6,
  }));
  return {
    schemaVersion: '1',
    kind: 'asvs.director-draft',
    intent: /[?？]/.test(command) ? 'question' : 'edit',
    reply: /[?？]/.test(command)
      ? '这是一个问题，我只回答而不修改工程。'
      : `已按「${command}」调整脚本。`,
    ...(/[?？]/.test(command) ? {} : { scenes }),
    openQuestions: [],
  };
}

export class DeterministicTestModel implements ModelPort {
  readonly providerName = 'deterministic_test';
  private calls = 0;
  private readonly script: string[];
  private readonly now: () => number;

  constructor(private readonly options: DeterministicTestModelOptions) {
    this.script = options.script ? [...options.script] : [];
    this.now = options.now ?? Date.now;
  }

  isConfigured(): boolean {
    return true;
  }

  health(): ModelHealth {
    return {
      configured: true,
      provider: this.providerName,
      model: this.options.config.model,
      synthetic: true,
      jsonMode: this.options.config.jsonMode,
    };
  }

  async generate(request: ModelGenerateRequest): Promise<ModelGenerateResult> {
    const startedAt = this.now();
    this.calls += 1;
    const scripted = this.options.script?.[this.calls - 1];
    const facts = extractFactsPayload(request.messages) as (FactsLike & { command?: string }) | undefined;
    let text: string;
    if (scripted !== undefined) {
      text = scripted;
    } else if (request.promptId === 'director.command') {
      text = JSON.stringify(commandDraft(facts ?? {}), null, 2);
    } else if (request.promptId === 'director.repair') {
      text = JSON.stringify(planDraft(facts ?? {}), null, 2);
    } else {
      text = JSON.stringify(planDraft(facts ?? {}), null, 2);
    }
    const promptChars = request.messages.reduce((sum, message) => sum + message.content.length, 0);
    return {
      text,
      finishReason: 'stop',
      usage: {
        inputTokens: Math.ceil(promptChars / 4),
        outputTokens: Math.ceil(text.length / 4),
      },
      provider: this.providerName,
      model: this.options.config.model,
      latencyMs: Math.max(0, this.now() - startedAt),
      synthetic: true,
      transportRetries: 0,
    };
  }
}

export class UnconfiguredModel implements ModelPort {
  readonly providerName = 'unconfigured';

  constructor(private readonly config: ModelRuntimeConfig) {}

  isConfigured(): boolean {
    return false;
  }

  health(): ModelHealth {
    return {
      configured: false,
      provider: this.providerName,
      model: this.config.model,
      synthetic: false,
      jsonMode: this.config.jsonMode,
    };
  }

  async generate(): Promise<never> {
    throw new ModelProviderError(
      'not_configured',
      '未配置 AI 导演模型（ASVS_DIRECTOR_PROVIDER），拒绝调用任何模型。',
      false,
    );
  }
}
