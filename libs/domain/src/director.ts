import { z } from 'zod';
import {
  directorChangeSchema,
  idSchema,
  isoDateSchema,
  sceneVisualTypeSchema,
  toneSchema,
  videoBriefSchema,
  videoModeSchema,
  videoProjectSchema,
  visualStyleSchema,
} from './schemas';

/**
 * Step 5E · real AI Director contracts (WP-13).
 *
 * The model never produces a `VideoProject`. It produces one narrow,
 * fully-validated draft: creative fields plus references to workspace facts
 * the server already holds. Claim eligibility, asset binding, ids, durations
 * and `real_demo` eligibility are all recomputed by the deterministic
 * compiler, so nothing the model says can change a claim's publishability.
 *
 * This module is browser-safe (Zod + plain data only), but it must stay out of
 * the initial bundle: the literal `DIRECTOR_DRAFT_KIND` is asserted by
 * `scripts/check-bundle-budget.mjs`. Import it only from lazily-loaded code.
 */

export const DIRECTOR_SCHEMA_VERSION = '1' as const;
/** Bundle-guard marker: an initial chunk containing this string fails CI. */
export const DIRECTOR_DRAFT_KIND = 'asvs.director-draft' as const;
export const DIRECTOR_POLICY_VERSION = 'director-v1' as const;

export const DIRECTOR_SCENE_ROLES = ['hook', 'feature', 'step', 'cta'] as const;
export const directorSceneRoleSchema = z.enum(DIRECTOR_SCENE_ROLES);
export type DirectorSceneRole = z.infer<typeof directorSceneRoleSchema>;

/**
 * Visual suggestions the model may make. `real_demo` is a *request*: the
 * compiler downgrades it to `motion` whenever the five eligibility conditions
 * are not all met (docs/17 §3.3 item 4).
 */
export const DIRECTOR_VISUAL_SUGGESTIONS = [
  'title',
  'motion',
  'real_demo',
  'generated',
  'cta',
] as const;
export const directorVisualSuggestionSchema = z.enum(DIRECTOR_VISUAL_SUGGESTIONS);
export type DirectorVisualSuggestion = z.infer<typeof directorVisualSuggestionSchema>;

export const DIRECTOR_COMMAND_INTENTS = [
  'edit',
  'reorder',
  'duration',
  'style',
  'add',
  'delete',
  'question',
  'refuse',
] as const;
export const directorCommandIntentSchema = z.enum(DIRECTOR_COMMAND_INTENTS);
export type DirectorCommandIntent = z.infer<typeof directorCommandIntentSchema>;

export const DIRECTOR_OUTCOMES = ['generated', 'repaired', 'fallback_required'] as const;
export const directorOutcomeSchema = z.enum(DIRECTOR_OUTCOMES);
export type DirectorOutcome = z.infer<typeof directorOutcomeSchema>;

export const DIRECTOR_GENERATION_KINDS = ['plan', 'command'] as const;
export const directorGenerationKindSchema = z.enum(DIRECTOR_GENERATION_KINDS);
export type DirectorGenerationKind = z.infer<typeof directorGenerationKindSchema>;

/**
 * Every reason a generation may end in `fallback_required`. These are stable
 * codes the browser maps to a rules draft plus an honest label; they are also
 * what the audit row stores, so a failure is always locatable.
 */
export const DIRECTOR_FALLBACK_REASONS = [
  'director_not_configured',
  'budget_exceeded',
  'provider_auth_failed',
  'provider_unavailable',
  'invalid_output',
  'policy_violation',
  'compile_failed',
  'no_eligible_features',
] as const;
export const directorFallbackReasonSchema = z.enum(DIRECTOR_FALLBACK_REASONS);
export type DirectorFallbackReason = z.infer<typeof directorFallbackReasonSchema>;

export const DIRECTOR_SOURCES = ['ai', 'ai_test', 'rules', 'rules_fallback'] as const;
export const directorSourceSchema = z.enum(DIRECTOR_SOURCES);
export type DirectorSource = z.infer<typeof directorSourceSchema>;

export const DIRECTOR_POLICY_SEVERITIES = ['blocker', 'auto_fixed', 'warning'] as const;
export const directorPolicySeveritySchema = z.enum(DIRECTOR_POLICY_SEVERITIES);

/**
 * One policy conclusion. `message` is written by our own code from fixed text
 * and ids only — never from the model's output or the workspace's raw text —
 * so a finding can never carry a secret into the audit table or the DOM.
 */
export const directorPolicyFindingV1Schema = z
  .object({
    ruleId: z.string().min(1).max(80),
    severity: directorPolicySeveritySchema,
    sceneRef: z.string().max(16).optional(),
    sceneId: idSchema.optional(),
    claimId: idSchema.optional(),
    featureId: idSchema.optional(),
    message: z.string().min(1).max(400),
  })
  .strict();
export type DirectorPolicyFindingV1 = z.infer<typeof directorPolicyFindingV1Schema>;

export const directorDraftSceneV1Schema = z
  .object({
    /** Model-internal reference (`s1`, `s2`, …); dropped after compiling. */
    ref: z.string().regex(/^s\d{1,2}$/),
    /** Command drafts only: keep this existing scene's id and revision. */
    existingSceneId: idSchema.optional(),
    role: directorSceneRoleSchema,
    featureId: idSchema.optional(),
    claimIds: z.array(idSchema).max(4),
    visualType: directorVisualSuggestionSchema,
    title: z.string().trim().min(1).max(40),
    intent: z.string().trim().min(1).max(80),
    narration: z.string().trim().min(1).max(320),
    caption: z.string().trim().min(1).max(64),
    durationSec: z.number().min(2.5).max(60),
  })
  .strict();
export type DirectorDraftSceneV1 = z.infer<typeof directorDraftSceneV1Schema>;

/** Scene-level invariants shared by the plan draft and the command draft. */
function refineDraftScenes(
  scenes: DirectorDraftSceneV1[],
  ctx: z.RefinementCtx,
  options: { requireHookAndCta: boolean },
): void {
  const refs = new Set<string>();
  const existing = new Set<string>();
  scenes.forEach((scene, index) => {
    if (refs.has(scene.ref)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', index, 'ref'], message: 'ref 必须唯一' });
    }
    refs.add(scene.ref);
    if (scene.existingSceneId) {
      if (existing.has(scene.existingSceneId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['scenes', index, 'existingSceneId'],
          message: 'existingSceneId 必须唯一',
        });
      }
      existing.add(scene.existingSceneId);
    }
    const primary = scene.role === 'feature' || scene.role === 'step';
    if (primary && !scene.featureId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scenes', index, 'featureId'],
        message: `${scene.role} 镜头必须引用 featureId`,
      });
    }
    const framing = scene.role === 'hook' || scene.role === 'cta';
    if (framing) {
      if (scene.claimIds.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['scenes', index, 'claimIds'],
          message: 'hook / cta 镜头不得引用声明',
        });
      }
      if (scene.visualType === 'real_demo') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['scenes', index, 'visualType'],
          message: 'hook / cta 镜头不得使用真实录屏',
        });
      }
    }
    if (scene.visualType === 'real_demo' && !primary) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scenes', index, 'visualType'],
        message: 'real_demo 只能出现在 feature / step 镜头',
      });
    }
  });
  if (options.requireHookAndCta && scenes.length >= 2) {
    if (scenes[0]!.role !== 'hook') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes', 0, 'role'], message: '首镜必须是 hook' });
    }
    if (scenes[scenes.length - 1]!.role !== 'cta') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scenes', scenes.length - 1, 'role'],
        message: '末镜必须是 cta',
      });
    }
  }
}

export const directorDraftV1Schema = z
  .object({
    schemaVersion: z.literal('1'),
    kind: z.literal(DIRECTOR_DRAFT_KIND),
    videoGoal: z.string().trim().min(1).max(200),
    audience: z.string().trim().min(1).max(120),
    scenes: z.array(directorDraftSceneV1Schema).min(3).max(12),
    openQuestions: z.array(z.string().trim().max(160)).max(5),
  })
  .strict()
  .superRefine((draft, ctx) => refineDraftScenes(draft.scenes, ctx, { requireHookAndCta: true }));
export type DirectorDraftV1 = z.infer<typeof directorDraftV1Schema>;

export const directorBriefPatchV1Schema = z
  .object({
    durationSec: z.number().min(5).max(300).optional(),
    tone: toneSchema.optional(),
    style: visualStyleSchema.optional(),
  })
  .strict();
export type DirectorBriefPatchV1 = z.infer<typeof directorBriefPatchV1Schema>;

export const directorCommandDraftV1Schema = z
  .object({
    schemaVersion: z.literal('1'),
    kind: z.literal(DIRECTOR_DRAFT_KIND),
    intent: directorCommandIntentSchema,
    reply: z.string().trim().min(1).max(600),
    briefPatch: directorBriefPatchV1Schema.optional(),
    scenes: z.array(directorDraftSceneV1Schema).min(1).max(12).optional(),
    openQuestions: z.array(z.string().trim().max(160)).max(5),
  })
  .strict()
  .superRefine((draft, ctx) => {
    const readOnly = draft.intent === 'question' || draft.intent === 'refuse';
    if (readOnly && draft.scenes) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes'], message: 'question / refuse 不得修改镜头' });
    }
    if (readOnly && draft.briefPatch) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['briefPatch'],
        message: 'question / refuse 不得修改简报',
      });
    }
    if (!readOnly && !draft.scenes) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['scenes'], message: '该意图必须给出完整镜头列表' });
    }
    if (draft.scenes) refineDraftScenes(draft.scenes, ctx, { requireHookAndCta: false });
  });
export type DirectorCommandDraftV1 = z.infer<typeof directorCommandDraftV1Schema>;

/** One model attempt as the audit row records it. Never carries raw output. */
export const directorAttemptV1Schema = z
  .object({
    attempt: z.number().int().min(1),
    kind: z.enum(['generate', 'repair']),
    finishReason: z.enum(['stop', 'length', 'content_filter', 'other']).optional(),
    errorCode: z.string().max(80).optional(),
    errorPaths: z.array(z.string().max(160)).max(20).optional(),
    inputTokens: z.number().int().min(0).optional(),
    outputTokens: z.number().int().min(0).optional(),
    latencyMs: z.number().int().min(0),
    requestId: z.string().max(200).optional(),
    transportRetries: z.number().int().min(0),
  })
  .strict();
export type DirectorAttemptV1 = z.infer<typeof directorAttemptV1Schema>;

export const directorGenerationSummaryV1Schema = z
  .object({
    id: z.string().regex(/^dgen_[A-Za-z0-9]{6,32}$/),
    kind: directorGenerationKindSchema,
    outcome: directorOutcomeSchema,
    provider: z.string().min(1),
    model: z.string().min(1),
    synthetic: z.boolean(),
    promptId: z.string().min(1),
    promptVersion: z.string().min(1),
    policyVersion: z.string().min(1),
    attempts: z.number().int().min(0),
    repairCount: z.number().int().min(0),
    inputTokens: z.number().int().min(0).optional(),
    outputTokens: z.number().int().min(0).optional(),
    costMicroUsd: z.number().int().min(0).optional(),
    costStatus: z.enum(['metered', 'unknown', 'not_billed']),
    latencyMs: z.number().int().min(0),
    findings: z.array(directorPolicyFindingV1Schema),
    openQuestions: z.array(z.string()),
    fallbackReason: directorFallbackReasonSchema.optional(),
    createdAt: isoDateSchema,
    workspaceRevision: z.number().int().min(0).optional(),
    videoId: idSchema.optional(),
  })
  .strict();
export type DirectorGenerationSummaryV1 = z.infer<typeof directorGenerationSummaryV1Schema>;

export const directorPlanRequestV1Schema = z
  .object({
    projectId: idSchema,
    videoTitle: z.string().trim().min(1).max(120),
    mode: videoModeSchema,
    brief: videoBriefSchema,
    /** Revision the client believes is on the server; mismatch → 409. */
    baseRevision: z.number().int().min(0),
  })
  .strict();
export type DirectorPlanRequestV1 = z.infer<typeof directorPlanRequestV1Schema>;

export const directorPlanResponseV1Schema = z
  .object({
    generation: directorGenerationSummaryV1Schema,
    video: videoProjectSchema.optional(),
  })
  .strict();
export type DirectorPlanResponseV1 = z.infer<typeof directorPlanResponseV1Schema>;

export const directorCommandRequestV1Schema = z
  .object({
    videoId: idSchema,
    command: z.string().trim().min(1).max(500),
    focusSceneId: idSchema.optional(),
    baseRevision: z.number().int().min(0),
  })
  .strict();
export type DirectorCommandRequestV1 = z.infer<typeof directorCommandRequestV1Schema>;

export const directorChangeListSchema = z.array(directorChangeSchema);

export const directorCommandResultV1Schema = z
  .object({
    intent: z.string().min(1).max(40),
    reply: z.string().min(1).max(600),
    changes: directorChangeListSchema,
    video: videoProjectSchema,
  })
  .strict();
export type DirectorCommandResultV1 = z.infer<typeof directorCommandResultV1Schema>;

export const directorCommandResponseV1Schema = z
  .object({
    generation: directorGenerationSummaryV1Schema,
    result: directorCommandResultV1Schema.optional(),
  })
  .strict();
export type DirectorCommandResponseV1 = z.infer<typeof directorCommandResponseV1Schema>;

export const directorHealthV1Schema = z
  .object({
    configured: z.boolean(),
    provider: z.string().min(1),
    model: z.string().min(1),
    synthetic: z.boolean(),
    jsonMode: z.enum(['json_schema', 'json_object', 'none']),
    promptVersions: z.record(z.string()),
    policyVersion: z.string().min(1),
    budget: z
      .object({
        perRequestUsd: z.number().min(0),
        dailyUsd: z.number().min(0),
        spentTodayUsd: z.number().min(0).optional(),
        budgetEnforced: z.boolean(),
      })
      .strict(),
  })
  .strict();
export type DirectorHealthV1 = z.infer<typeof directorHealthV1Schema>;

export const directorGenerationListResponseV1Schema = z
  .object({ generations: z.array(directorGenerationSummaryV1Schema) })
  .strict();

export const directorErrorResponseV1Schema = z
  .object({
    error: z.object({
      code: z.string(),
      message: z.string(),
      details: z.unknown().optional(),
    }),
  })
  .passthrough();

/** Roles as the compiler maps them onto `Scene` data. */
export function directorRoleForScene(scene: {
  order: number;
  total: number;
  visualType: string;
}): DirectorSceneRole {
  if (scene.visualType === 'title') return 'hook';
  if (scene.visualType === 'cta') return 'cta';
  return scene.order === 0 ? 'hook' : 'feature';
}

/** Kept for the HTTP adapter: re-exported so it validates without a barrel. */
export const directorSceneVisualTypeSchema = sceneVisualTypeSchema;
