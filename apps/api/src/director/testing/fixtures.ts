import { type DirectorDraftSceneV1, type DirectorDraftV1 } from '@asvs/domain/director';
import type {
  Asset,
  Claim,

  Feature,
  Project,
  Scene,
  VideoBrief,
  VideoProject,
} from '@asvs/domain';
import type { DirectorRuntimeConfig } from '../types';

/**
 * Hand-built workspace facts for the 5E tests.
 *
 * `apps/api` may not import `@asvs/mock-data` (Nx: `type:api` depends only on
 * domain / port / adapter), so these builders are deliberately local and
 * minimal. They produce *valid* domain objects, which matters: the compiler's
 * second validation runs `videoProjectSchema`, so a sloppy fixture would make
 * every test fail for the wrong reason.
 */

export const ISO = '2026-11-29T08:00:00.000Z';

export function config(overrides: Partial<DirectorRuntimeConfig> = {}): DirectorRuntimeConfig {
  return {
    model: {
      provider: 'deterministic_test',
      model: 'scripted-v1',
      jsonMode: 'json_schema',
      timeoutMs: 1_000,
      maxRetries: 0,
      temperature: 0,
      maxOutputTokens: 2_000,
    },
    maxRepairs: 2,
    maxConcurrent: 2,
    priceInputPerMTok: 3,
    priceOutputPerMTok: 15,
    maxCostUsdPerRequest: 0.5,
    dailyBudgetUsd: 5,
    ...overrides,
  };
}

export function project(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj_dir',
    name: 'Director',
    productName: 'Lumen',
    description: '为产品团队制作发布视频的工作台。',
    website: 'https://lumen.example.invalid',
    stage: 'active',
    brand: {
      logoText: 'LUM',
      logoMark: 'orbit',
      primary: '#E8A44C',
      secondary: '#23262D',
      fontPair: 'grotesk',
      style: 'editorial',
      intro: '',
      outro: '',
    },
    sources: [],
    defaultAspect: '16:9',
    defaultLanguage: 'zh-CN',
    templateId: 'tpl_signal',
    analysisCount: 0,
    createdAt: ISO,
    updatedAt: ISO,
    demo: true,
    ...overrides,
  };
}

export function feature(overrides: Partial<Feature> = {}): Feature {
  return {
    id: 'feat_knowledge',
    projectId: 'proj_dir',
    name: '知识中心',
    summary: '每个卖点都能回到已核验的证据。',
    category: '知识',
    status: 'verified',
    confidence: 92,
    userConfirmed: true,
    sourceRefs: [],
    claimIds: ['claim_pub'],
    prIds: [],
    demoRoute: '/videos',
    updatedAt: ISO,
    tags: [],
    demo: true,
    ...overrides,
  };
}

export function claim(overrides: Partial<Claim> = {}): Claim {
  return {
    id: 'claim_pub',
    projectId: 'proj_dir',
    featureId: 'feat_knowledge',
    statement: '每个卖点都能回到已核验的证据。',
    audience: '产品经理',
    status: 'verified',
    eligibility: 'publishable',
    evidenceIds: [],
    demo: true,
    ...overrides,
  };
}

export function asset(overrides: Partial<Asset> = {}): Asset {
  return {
    id: 'asset_capture_1',
    projectId: 'proj_dir',
    name: '知识中心录屏',
    kind: 'capture',
    durationSec: 12,
    description: '真实录屏',
    palette: ['#1B1D22', '#E8A44C'],
    mock: true,
    ...overrides,
  };
}

export function brief(overrides: Partial<VideoBrief> = {}): VideoBrief {
  return {
    objective: '介绍知识中心',
    audience: '产品团队',
    featureIds: ['feat_knowledge'],
    durationSec: 22,
    aspect: '16:9',
    language: 'zh-CN',
    tone: 'confident',
    style: 'editorial',
    templateId: 'tpl_signal',
    useRealCapture: true,
    useGeneratedVisuals: false,
    cta: '现在就开始',
    bannedPhrases: [],
    ...overrides,
  };
}

export function scene(overrides: Partial<Scene> = {}): Scene {
  return {
    id: 'scene_intro',
    order: 0,
    revision: 1,
    title: '开场',
    intent: '建立注意力',
    narration: '这次更新值得你花一点时间。',
    caption: '这次更新',
    durationSec: 4,
    visualType: 'title',
    templateId: 'tpl_signal',
    claimIds: [],
    status: 'draft',
    look: 'cinematic',
    brightness: 1,
    vignette: true,
    ...overrides,
  };
}

export function video(overrides: Partial<VideoProject> = {}): VideoProject {
  return {
    id: 'vid_existing',
    projectId: 'proj_dir',
    title: '现有视频',
    mode: 'release_video',
    stage: 'script_review',
    fps: 30,
    // Sums to the scenes below (4 + 10 + 4), so an edit that changes nothing
    // stays a no-op instead of tripping `alignDuration`.
    brief: brief({ durationSec: 18 }),
    scenes: [
      scene(),
      scene({
        id: 'scene_feature',
        order: 1,
        title: '知识中心',
        intent: '展示功能',
        narration: '每个卖点都能回到已核验的证据。',
        caption: '知识中心',
        durationSec: 10,
        visualType: 'motion',
        featureId: 'feat_knowledge',
        claimIds: ['claim_pub'],
      }),
      scene({
        id: 'scene_cta',
        order: 2,
        title: '现在就开始',
        intent: '收束',
        narration: '现在就开始。',
        caption: '现在就开始',
        durationSec: 4,
        visualType: 'cta',
        look: 'clean',
      }),
    ],
    directorMessages: [],
    scriptVersion: 1,
    createdAt: ISO,
    updatedAt: ISO,
    demo: true,
    ...overrides,
  };
}

export function draftScene(overrides: Partial<DirectorDraftSceneV1> = {}): DirectorDraftSceneV1 {
  return {
    ref: 's1',
    role: 'hook',
    claimIds: [],
    visualType: 'title',
    title: '这次更新',
    intent: '建立注意力',
    narration: '这次更新，值得你花一点时间。',
    caption: '这次更新',
    durationSec: 5,
    ...overrides,
  };
}

export function draft(overrides: Partial<DirectorDraftV1> = {}): DirectorDraftV1 {
  return {
    schemaVersion: '1',
    kind: 'asvs.director-draft',
    videoGoal: '介绍知识中心',
    audience: '产品团队',
    scenes: [
      draftScene(),
      draftScene({
        ref: 's2',
        role: 'feature',
        featureId: 'feat_knowledge',
        claimIds: ['claim_pub'],
        visualType: 'motion',
        title: '知识中心',
        intent: '展示功能',
        narration: '每个卖点都能回到已核验的证据。',
        caption: '知识中心',
        durationSec: 10,
      }),
      draftScene({
        ref: 's3',
        role: 'cta',
        visualType: 'cta',
        title: '现在就开始',
        intent: '收束叙事',
        narration: '现在就开始。',
        caption: '现在就开始',
        durationSec: 4,
      }),
    ],
    openQuestions: [],
    ...overrides,
  };
}

/** Deterministic id factory so tests can assert exact ids. */
export function ids(prefix = 'x'): (kind: 'vid' | 'scene', path: string) => string {
  return (kind, path) => `${kind}_${prefix}${path.replace(/[^a-z0-9]/gi, '').slice(0, 8)}`;
}
