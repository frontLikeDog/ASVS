import { type DirectorCommandDraftV1, type DirectorDraftSceneV1, type DirectorDraftV1, type DirectorPolicyFindingV1 } from '@asvs/domain/director';
import { randomBytes } from 'node:crypto';
import type {
  Asset,
  Claim,
  DirectorChange,

  Feature,
  Project,
  Scene,
  SceneLook,
  SceneVisualType,
  VideoBrief,
  VideoMode,
  VideoProject,
} from '@asvs/domain';
import {
  MIN_SCENE_DURATION,
  buildRenderInput,
  buildStoryboardV1,
  evaluateClaimGate,
  resolveClaimPublishEligibility,
  round1,
  totalDuration,
  videoProjectSchema,
  withTargetDuration,
} from '@asvs/domain';
import { LIMITATION_PATTERN } from '../qa/fact-content-qa';
import { scrubText } from './text-utils';

/**
 * Deterministic compiler (docs/17 §3.3).
 *
 * Input: a schema- and policy-validated draft plus workspace facts.
 * Output: a fully validated `VideoProject`, the findings that describe what the
 * compiler had to change, and (for command drafts) a change list computed by
 * comparing old and new — never from what the model claims it did.
 *
 * Everything that must be *true* is decided here, not by the model:
 * ids, ordering, revision semantics, engineering fields, asset binding,
 * `real_demo` eligibility, limitation suffixes and durations.
 */

export interface CompilePlanInput {
  draft: DirectorDraftV1;
  project: Project;
  brief: VideoBrief;
  mode: VideoMode;
  videoTitle: string;
  features: Feature[];
  claims: Claim[];
  assets: Asset[];
  /** Findings from policy, so the compiler can honour its auto-fixes. */
  autoFixed: DirectorPolicyFindingV1[];
  warnings: DirectorPolicyFindingV1[];
  now: string;
  /** Deterministic id derivation (see `deriveId`); defaults to random hex. */
  idFactory?: (kind: 'vid' | 'scene', path: string) => string;
}

export interface CompileCommandInput {
  draft: DirectorCommandDraftV1;
  original: VideoProject;
  project: Project;
  features: Feature[];
  claims: Claim[];
  assets: Asset[];
  autoFixed: DirectorPolicyFindingV1[];
  warnings: DirectorPolicyFindingV1[];
  now: string;
  idFactory?: (kind: 'vid' | 'scene', path: string) => string;
}

export interface CompilePlanResult {
  ok: true;
  video: VideoProject;
  findings: DirectorPolicyFindingV1[];
}

export interface CompileCommandResult {
  ok: true;
  video: VideoProject;
  changes: DirectorChange[];
  findings: DirectorPolicyFindingV1[];
}

export interface CompileFailure {
  ok: false;
  /** `compile_failed`; the message names the invariant, never a raw value. */
  message: string;
  findings: DirectorPolicyFindingV1[];
}

export type CompileResult =
  | { ok: true; kind: 'plan'; plan: CompilePlanResult }
  | { ok: true; kind: 'command'; command: CompileCommandResult }
  | CompileFailure;

// ── Deterministic ids ───────────────────────────────────────────────────────

/**
 * Ids are derived from `idFactory` when supplied (the service passes one that
 * hashes the idempotency key), so replaying the same request produces the same
 * video. Without it, random hex keeps two identical prompts from colliding.
 */
function defaultIdFactory(): (kind: 'vid' | 'scene', path: string) => string {
  return (kind) => `${kind}_${randomBytes(6).toString('hex')}`;
}

// ── Shared helpers ──────────────────────────────────────────────────────────

function claimIndex(claims: Claim[]): Map<string, Claim> {
  return new Map(claims.map((claim) => [claim.id, claim]));
}

/**
 * Whether a `real_demo` suggestion survives. All five conditions from docs/17
 * §3.3 item 4; the policy's auto-fix report is a *hint*, the authoritative
 * decision is recomputed here from the workspace.
 */
export function realDemoEligible(
  scene: DirectorDraftSceneV1,
  brief: VideoBrief,
  features: Map<string, Feature>,
  claims: Map<string, Claim>,
  captureCount: number,
): boolean {
  if (!scene.featureId) return false;
  const feature = features.get(scene.featureId);
  if (!feature) return false;
  if (!brief.featureIds.includes(feature.id)) return false;
  if (!feature.demoRoute.trim()) return false;
  if (feature.status === 'stale') return false;
  if (!brief.useRealCapture) return false;
  if (captureCount === 0) return false;
  if (scene.claimIds.length === 0) return false;
  return scene.claimIds.every((claimId) => {
    const claim = claims.get(claimId);
    if (!claim) return false;
    return resolveClaimPublishEligibility(claim) === 'publishable' && claim.status === 'verified';
  });
}

/**
 * Limitation suffix for a scene citing non-publishable claims. Mirrors
 * `director-service.ts` L73 so the rules fallback and the AI path use the same
 * wording — a reviewer should not be able to tell which path produced it.
 */
export function limitationSuffix(claim: Claim | undefined): string {
  if (!claim) return '（未关联已核验证据）';
  const eligibility = resolveClaimPublishEligibility(claim);
  if (eligibility === 'needs_qualification') {
    const env = claim.verification?.environmentId;
    if (env && env !== 'unverified' && env !== 'production') {
      return `（仅 ${env} 环境，非生产可用）`;
    }
    if (claim.verification?.releaseTag) {
      return `（随 Release ${claim.verification.releaseTag} 发布，待生产运行态验证）`;
    }
    return '（待验证能力，以实际环境为准）';
  }
  if (eligibility === 'blocked_unverified') return '（已合并待验证，尚未上线）';
  if (eligibility === 'blocked_stale') return '（源码证据已过期，需重新验证）';
  if (eligibility === 'blocked_rejected') return '（声明已被人工驳回）';
  switch (claim.status) {
    case 'supported':
      return '（预发布能力，以实际环境为准）';
    case 'proposed':
      return '（能力待验证）';
    case 'stale':
      return '（证据已过期，需重新验证）';
    case 'rejected':
      return '（声明未通过验证）';
    default:
      return '';
  }
}

function mostRestrictiveClaim(claimIds: string[], claims: Map<string, Claim>): Claim | undefined {
  const order = ['blocked_rejected', 'blocked_stale', 'blocked_unverified', 'needs_qualification', 'publishable'];
  let picked: Claim | undefined;
  let rank = order.length;
  for (const claimId of claimIds) {
    const claim = claims.get(claimId);
    if (!claim) continue;
    const index = order.indexOf(resolveClaimPublishEligibility(claim));
    if (index >= 0 && index < rank) {
      rank = index;
      picked = claim;
    }
  }
  return picked;
}

/** `createVideoPlan`'s asset rules: capture / b-roll / generated pools. */
function pickAssets(assets: Asset[], projectId: string) {
  const projectAssets = assets.filter((asset) => asset.projectId === projectId);
  return {
    captures: projectAssets.filter((asset) => asset.kind === 'capture'),
    motion:
      projectAssets.find((asset) => asset.kind === 'b-roll' && !asset.description.includes('生成')) ??
      projectAssets.find((asset) => asset.kind === 'b-roll'),
    generated:
      projectAssets.find((asset) => asset.description.includes('生成')) ??
      projectAssets.find((asset) => asset.kind === 'b-roll'),
  };
}

type AssetPools = ReturnType<typeof pickAssets>;

function lookFor(visualType: SceneVisualType): SceneLook {
  if (visualType === 'real_demo') return 'warm';
  if (visualType === 'title') return 'cinematic';
  return 'clean';
}

function normalizeText(value: string, max: number): string {
  const text = scrubText(value);
  return text.length <= max ? text : text.slice(0, max).trimEnd();
}

function appendLimitation(caption: string, suffix: string, max = 120): string {
  if (!suffix) return caption;
  const base = caption.trim();
  if (base.includes(suffix)) return base;
  const combined = `${base}${suffix}`;
  if (combined.length <= max) return combined;
  // Keep the qualifier intact: it is the legally meaningful part. Trim the
  // creative copy instead, but never below a readable stub.
  const room = Math.max(8, max - suffix.length);
  return `${base.slice(0, room).trimEnd()}${suffix}`;
}

interface CompileSceneArgs {
  draftScene: DirectorDraftSceneV1;
  index: number;
  brief: VideoBrief;
  features: Map<string, Feature>;
  claims: Map<string, Claim>;
  pools: AssetPools;
  captureIndex: number;
  findings: DirectorPolicyFindingV1[];
  warnings: DirectorPolicyFindingV1[];
  /** New id, or the preserved id for a command draft scene. */
  id: string;
  revision: number;
}

function compileScene(args: CompileSceneArgs): Scene {
  const { draftScene, brief, features, claims, pools, findings, warnings } = args;
  const feature = draftScene.featureId ? features.get(draftScene.featureId) : undefined;

  // 1 · Visual type: the compiler decides, not the model.
  let visualType: SceneVisualType = draftScene.visualType;
  if (draftScene.role === 'hook' && visualType !== 'title') {
    visualType = 'title';
    findings.push(autoFix('director.role_visual_mismatch', '开头镜头固定使用标题画面。', draftScene.ref));
  } else if (draftScene.role === 'cta' && visualType !== 'cta') {
    visualType = 'cta';
    findings.push(autoFix('director.role_visual_mismatch', '结尾镜头固定使用 CTA 画面。', draftScene.ref));
  } else if (visualType === 'real_demo' && draftScene.role !== 'feature' && draftScene.role !== 'step') {
    visualType = 'motion';
    findings.push(
      autoFix('director.real_demo_not_eligible', '真实录屏只能用于功能镜头，已降为动效。', draftScene.ref),
    );
  } else if (visualType === 'real_demo') {
    const captureAssets = pools.captures;
    const eligible = realDemoEligible(draftScene, brief, features, claims, captureAssets.length);
    if (!eligible) {
      visualType = 'motion';
      findings.push(
        autoFix(
          'director.real_demo_not_eligible',
          '真实录屏条件未全部满足（声明未核验 / 无录屏素材 / 无演示路由），已降为动效。',
          draftScene.ref,
        ),
      );
    } else if (!feature) {
      visualType = 'motion';
    }
  }

  // 2 · Asset binding: chosen here from the pools, never by the model.
  let assetId: string | undefined;
  if (visualType === 'real_demo') {
    const capture = pools.captures[args.captureIndex % Math.max(1, pools.captures.length)];
    assetId = capture?.id;
    if (!assetId) {
      visualType = 'motion';
      findings.push(autoFix('director.real_demo_not_eligible', '缺少录屏素材，已降为动效。', draftScene.ref));
    }
  }
  if (!assetId) {
    if (visualType === 'motion') assetId = pools.motion?.id;
    else if (visualType === 'generated') assetId = pools.generated?.id;
  }

  // 3 · Claims: `blocked_*` claims are dropped outright. The 5A gate fails a
  // run whose scene cites any blocked claim, so keeping one here would produce
  // a video the downstream pipeline rejects — the compiler must deliver
  // something 5A/5B/5C can actually consume (docs/17 E3).
  const claimIds: string[] = [];
  for (const claimId of draftScene.claimIds) {
    const claim = claims.get(claimId);
    if (!claim) continue;
    if (resolveClaimPublishEligibility(claim) === 'publishable') {
      claimIds.push(claimId);
      continue;
    }
    if (resolveClaimPublishEligibility(claim) === 'needs_qualification') {
      claimIds.push(claimId);
      continue;
    }
    findings.push(
      autoFix(
        'director.blocked_claim_dropped',
        '镜头引用了不可发布的声明，已从该镜头移除（保留事实记录在知识中心）。',
        draftScene.ref,
      ),
    );
  }

  // 4 · Copy: trimmed to the schema's limits, qualification enforced.
  const title = normalizeText(draftScene.title, 40);
  let narration = normalizeText(draftScene.narration, 320);
  let caption = normalizeText(draftScene.caption, 64);
  if (!narration) narration = title;
  if (!caption) caption = title;

  let limited = false;
  const restrictive = mostRestrictiveClaim(claimIds, claims);
  if (restrictive && resolveClaimPublishEligibility(restrictive) !== 'publishable') {
    // The qualifier lives on the caption, which is what QA reads; adding it to
    // the narration too would be repeated aloud, so it is not duplicated there.
    if (!LIMITATION_PATTERN.test(caption)) {
      caption = appendLimitation(caption, limitationSuffix(restrictive));
      limited = true;
      findings.push(
        autoFix(
          'director.missing_qualification',
          '镜头引用了尚未核验的声明，字幕已追加限定表述。',
          draftScene.ref,
        ),
      );
    } else {
      limited = true;
    }
  }

  const needsReview = warnings.some(
    (item) => item.sceneRef === draftScene.ref && item.ruleId === 'director.unsupported_number',
  );

  return {
    id: args.id,
    order: args.index,
    revision: args.revision,
    title,
    intent: normalizeText(draftScene.intent, 80) || `展示功能：${feature?.name ?? title}`,
    narration,
    caption,
    durationSec: round1(
      Math.max(MIN_SCENE_DURATION, Math.min(60, draftScene.durationSec)),
    ),
    visualType,
    templateId: brief.templateId,
    ...(draftScene.featureId ? { featureId: draftScene.featureId } : {}),
    claimIds,
    ...(assetId ? { assetId } : {}),
    status: needsReview ? 'review' : 'draft',
    look: lookFor(visualType),
    brightness: 1,
    vignette: visualType !== 'real_demo',
    ...(limited
      ? { notes: '关联声明尚未核验，已保留限定表述；发布前需补齐证据。' }
      : {}),
  };
}

function autoFix(ruleId: string, message: string, sceneRef?: string): DirectorPolicyFindingV1 {
  return {
    ruleId,
    severity: 'auto_fixed',
    message,
    ...(sceneRef ? { sceneRef } : {}),
  };
}

/** Applies `withTargetDuration` and reports when it had to move durations. */
function alignDuration(
  scenes: Scene[],
  brief: VideoBrief,
  findings: DirectorPolicyFindingV1[],
): Scene[] {
  const minTotal = round1(scenes.length * MIN_SCENE_DURATION);
  const target = round1(Math.max(minTotal, Math.min(300, brief.durationSec)));
  const before = totalDuration(scenes);
  const aligned = withTargetDuration(scenes, target);
  const after = totalDuration(aligned);
  if (Math.abs(before - after) > 0.05) {
    findings.push(
      autoFix(
        'director.duration_out_of_range',
        `总时长由 ${before}s 对齐到简报目标 ${after}s。`,
      ),
    );
  }
  return aligned;
}

/**
 * Second-pass validation. Every check must pass or the generation is a
 * `compile_failed` fallback — never a half-valid video.
 */
function validateCompiled(
  video: VideoProject,
  project: Project,
  features: Feature[],
  assets: Asset[],
  claims: Claim[],
): string | null {
  const parsed = videoProjectSchema.safeParse(video);
  if (!parsed.success) {
    return `videoProjectSchema 校验失败：${parsed.error.issues.map((issue) => issue.path.join('.')).slice(0, 3).join(', ')}`;
  }
  if (video.scenes.length === 0) return '分镜为空。';
  if (video.scenes.some((scene) => scrubText(scene.narration).length === 0)) {
    return '存在旁白为空的分镜。';
  }
  try {
    buildStoryboardV1(parsed.data);
  } catch (error) {
    return `buildStoryboardV1 失败：${error instanceof Error ? error.message.slice(0, 120) : '未知错误'}`;
  }
  if (video.brief.aspect === '16:9') {
    try {
      buildRenderInput({
        video: parsed.data,
        project,
        features: features.filter((feature) => video.brief.featureIds.includes(feature.id)),
        assets,
      });
    } catch (error) {
      return `buildRenderInput 失败：${error instanceof Error ? error.message.slice(0, 120) : '未知错误'}`;
    }
  }
  const known = claimIndex(claims);
  for (const scene of video.scenes) {
    for (const claimId of scene.claimIds) {
      const claim = known.get(claimId);
      if (!claim) return `编译结果引用了不存在的声明 ${claimId}`;
      if (resolveClaimPublishEligibility(claim) !== 'publishable' &&
          resolveClaimPublishEligibility(claim) !== 'needs_qualification') {
        return `编译结果仍引用不可发布声明 ${claimId}`;
      }
    }
  }
  return null;
}

// ── Plan compilation ────────────────────────────────────────────────────────

export function compilePlan(input: CompilePlanInput): CompileResult {
  const idFactory = input.idFactory ?? defaultIdFactory();
  const features = new Map(input.features.map((feature) => [feature.id, feature]));
  const claims = claimIndex(input.claims);
  const pools = pickAssets(input.assets, input.project.id);
  const findings: DirectorPolicyFindingV1[] = [];

  const scenes = input.draft.scenes.map((draftScene, index) =>
    compileScene({
      draftScene,
      index,
      brief: input.brief,
      features,
      claims,
      pools,
      captureIndex: index,
      findings,
      warnings: input.warnings,
      id: idFactory('scene', `scene:${index}`),
      revision: 1,
    }),
  );

  const timed = alignDuration(scenes, input.brief, findings);
  const actualDuration = totalDuration(timed);
  const video = buildVideoProject({
    id: idFactory('vid', 'video'),
    project: input.project,
    title: input.videoTitle,
    mode: input.mode,
    brief: { ...input.brief, durationSec: actualDuration },
    scenes: timed,
    scriptVersion: 1,
    now: input.now,
    model: input.draft,
    findings,
  });

  const failure = validateCompiled(video, input.project, input.features, input.assets, input.claims);
  if (failure) return { ok: false, message: failure, findings };

  return {
    ok: true,
    kind: 'plan',
    plan: {
      ok: true,
      video,
      findings: [...input.autoFixed, ...input.warnings, ...findings],
    },
  };
}

// ── Command compilation ─────────────────────────────────────────────────────

function sceneContentKey(scene: Scene): string {
  return [
    scene.title,
    scene.intent,
    scene.narration,
    scene.caption,
    scene.visualType,
    scene.featureId ?? '',
    scene.claimIds.join(','),
    scene.assetId ?? '',
  ].join('\u0001');
}

function contentChanged(before: Scene | undefined, after: Scene): boolean {
  if (!before) return true;
  return (
    sceneContentKey(before) !== sceneContentKey(after) ||
    Math.abs(before.durationSec - after.durationSec) > 0.001
  );
}

function describeContentChange(before: Scene, after: Scene): string {
  if (before.narration !== after.narration) return '旁白';
  if (before.caption !== after.caption) return '字幕';
  if (before.title !== after.title) return '标题';
  if (before.visualType !== after.visualType) return '视觉类型';
  if (before.durationSec !== after.durationSec) return '时长';
  return '镜头';
}

/** Computes the change list by diffing old vs new — the model's list is ignored. */
export function computeChanges(original: VideoProject, next: VideoProject): DirectorChange[] {
  const changes: DirectorChange[] = [];
  const before = new Map(original.scenes.map((scene) => [scene.id, scene]));
  const afterIds = new Set(next.scenes.map((scene) => scene.id));

  const removed = original.scenes.filter((scene) => !afterIds.has(scene.id));
  for (const scene of removed) {
    changes.push({
      field: 'scenes',
      label: '删除分镜',
      from: `镜头 ${scene.order + 1} · ${scene.title}`,
      to: '已移除',
    });
  }
  const added = next.scenes.filter((scene) => !before.has(scene.id));
  for (const scene of added) {
    changes.push({
      field: 'scenes',
      label: '新增分镜',
      from: '新建',
      to: `镜头 ${scene.order + 1} · ${scene.title}`,
    });
  }
  for (const scene of next.scenes) {
    const previous = before.get(scene.id);
    if (!previous) continue;
    if (previous.order !== scene.order) {
      changes.push({
        field: `scene.${scene.id}.order`,
        label: `镜头 ${previous.order + 1} → ${scene.order + 1} 顺序`,
        from: `第 ${previous.order + 1} 位`,
        to: `第 ${scene.order + 1} 位`,
      });
    }
    if (previous.narration !== scene.narration) {
      changes.push({
        field: `scene.${scene.id}.narration`,
        label: `镜头 ${scene.order + 1} 旁白`,
        from: previous.narration,
        to: scene.narration,
      });
    }
    if (previous.caption !== scene.caption) {
      changes.push({
        field: `scene.${scene.id}.caption`,
        label: `镜头 ${scene.order + 1} 字幕`,
        from: previous.caption,
        to: scene.caption,
      });
    }
    if (previous.title !== scene.title) {
      changes.push({
        field: `scene.${scene.id}.title`,
        label: `镜头 ${scene.order + 1} 标题`,
        from: previous.title,
        to: scene.title,
      });
    }
    if (previous.visualType !== scene.visualType) {
      changes.push({
        field: `scene.${scene.id}.visualType`,
        label: `镜头 ${scene.order + 1} 视觉类型`,
        from: previous.visualType,
        to: scene.visualType,
      });
    }
    if (Math.abs(previous.durationSec - scene.durationSec) > 0.001) {
      changes.push({
        field: `scene.${scene.id}.duration`,
        label: `镜头 ${scene.order + 1} 时长`,
        from: `${previous.durationSec}s`,
        to: `${scene.durationSec}s`,
      });
    }
  }
  if (Math.abs(original.brief.durationSec - next.brief.durationSec) > 0.001) {
    changes.push({
      field: 'brief.durationSec',
      label: '视频时长',
      from: `${original.brief.durationSec}s`,
      to: `${next.brief.durationSec}s`,
    });
  }
  const briefFields: Array<{ key: 'tone' | 'style' | 'audience' | 'objective' | 'cta' }> = [
    { key: 'tone' },
    { key: 'style' },
    { key: 'audience' },
    { key: 'objective' },
    { key: 'cta' },
  ];
  for (const { key } of briefFields) {
    if (original.brief[key] !== next.brief[key]) {
      changes.push({
        field: `brief.${key}`,
        label: `简报·${key}`,
        from: String(original.brief[key]),
        to: String(next.brief[key]),
      });
    }
  }
  if (original.brief.featureIds.join(',') !== next.brief.featureIds.join(',')) {
    changes.push({
      field: 'brief.featureIds',
      label: '功能卖点',
      from: `${original.brief.featureIds.length} 个`,
      to: `${next.brief.featureIds.length} 个`,
    });
  }
  return changes;
}

export function compileCommand(input: CompileCommandInput): CompileResult {
  const { original, draft } = input;
  const idFactory = input.idFactory ?? defaultIdFactory();
  const features = new Map(input.features.map((feature) => [feature.id, feature]));
  const claims = claimIndex(input.claims);
  const pools = pickAssets(input.assets, input.project.id);
  const findings: DirectorPolicyFindingV1[] = [];

  const brief: VideoBrief = {
    ...original.brief,
    ...(draft.briefPatch?.durationSec !== undefined
      ? { durationSec: draft.briefPatch.durationSec }
      : {}),
    ...(draft.briefPatch?.tone ? { tone: draft.briefPatch.tone } : {}),
    ...(draft.briefPatch?.style ? { style: draft.briefPatch.style } : {}),
  };
  if (draft.briefPatch?.style) {
    // `style` and `templateId` travel together in the existing UI contract.
    const template =
      draft.briefPatch.style === 'minimal'
        ? 'tpl_grid'
        : draft.briefPatch.style === 'bold'
          ? 'tpl_type'
          : draft.briefPatch.style === 'product'
            ? 'tpl_bloom'
            : 'tpl_signal';
    brief.templateId = template;
  }

  const existingById = new Map(original.scenes.map((scene) => [scene.id, scene]));
  const compiledScenes = (draft.scenes ?? []).map((draftScene, index) => {
    const existing = draftScene.existingSceneId
      ? existingById.get(draftScene.existingSceneId)
      : undefined;
    return {
      draftScene,
      existing,
      compiled: compileScene({
        draftScene,
        index,
        brief,
        features,
        claims,
        pools,
        captureIndex: index,
        findings,
        warnings: input.warnings,
        id: existing?.id ?? idFactory('scene', `scene:${index}`),
        revision: existing?.revision ?? 1,
      }),
    };
  });

  const targetDuration = brief.durationSec;
  const timed = alignDuration(
    compiledScenes.map((entry) => entry.compiled),
    { ...brief, durationSec: targetDuration },
    findings,
  );
  const mergedBrief: VideoBrief = {
    ...brief,
    templateId: brief.templateId,
    durationSec: totalDuration(timed),
    featureIds: mergeFeatureIds(original.brief.featureIds, timed),
  };
  // Revision is decided *after* duration alignment: `withTargetDuration`
  // rescales every scene, so comparing before it would both miss real changes
  // and bump scenes the compile did not touch.
  const nextScenes: Scene[] = timed.map((scene, index) => {
    const existing = compiledScenes[index]?.existing;
    const ordered: Scene = { ...scene, order: index, templateId: mergedBrief.templateId };
    if (!existing) return ordered;
    if (!contentChanged(existing, ordered)) return { ...ordered, revision: existing.revision };
    // Revision bumps only when the scene's content actually changed, which
    // keeps 5F-style partial invalidation meaningful.
    return {
      ...ordered,
      revision: existing.revision + 1,
      status: ordered.status === 'review' ? ('review' as const) : ('draft' as const),
      notes: ordered.notes ?? `由 AI 导演修改：${describeContentChange(existing, ordered)}。`,
    };
  });

  // `scriptVersion` is earned, not granted: it only advances when the compiled
  // result actually differs, so a "question" or a no-op edit never
  // invalidates a frozen storyboard (AC-05).
  const contentDiffers =
    original.brief.tone !== mergedBrief.tone ||
    original.brief.style !== mergedBrief.style ||
    original.brief.templateId !== mergedBrief.templateId ||
    original.brief.durationSec !== mergedBrief.durationSec ||
    original.brief.featureIds.join(',') !== mergedBrief.featureIds.join(',') ||
    nextScenes.length !== original.scenes.length ||
    nextScenes.some((scene, index) => {
      const previous = existingById.get(scene.id);
      if (!previous) return true;
      return contentChanged(previous, scene) || previous.order !== index;
    });
  const changes = contentDiffers ? computeChanges(original, { ...original, brief: mergedBrief, scenes: nextScenes }) : [];
  if (mergedBrief.templateId !== original.brief.templateId) {
    changes.push({
      field: 'brief.templateId',
      label: '视频模板',
      from: original.brief.templateId,
      to: mergedBrief.templateId,
    });
  }
  const video: VideoProject = {
    ...original,
    brief: mergedBrief,
    scenes: nextScenes,
    scriptVersion: contentDiffers ? original.scriptVersion + 1 : original.scriptVersion,
    updatedAt: contentDiffers ? input.now : original.updatedAt,
  };

  const failure = validateCompiled(video, input.project, input.features, input.assets, input.claims);
  if (failure) return { ok: false, message: failure, findings };

  return {
    ok: true,
    kind: 'command',
    command: {
      ok: true,
      video,
      changes,
      findings: [...input.autoFixed, ...input.warnings, ...findings],
    },
  };
}

/** Feature order follows the storyboard, then keeps anything not represented. */
function mergeFeatureIds(current: string[], scenes: Scene[]): string[] {
  const ordered: string[] = [];
  for (const scene of scenes) {
    if (scene.featureId && !ordered.includes(scene.featureId)) ordered.push(scene.featureId);
  }
  for (const id of current) if (!ordered.includes(id)) ordered.push(id);
  return ordered;
}

// ── Video construction ──────────────────────────────────────────────────────

interface BuildVideoArgs {
  id: string;
  project: Project;
  title: string;
  mode: VideoMode;
  brief: VideoBrief;
  scenes: Scene[];
  scriptVersion: number;
  now: string;
  model: DirectorDraftV1 | DirectorCommandDraftV1;
  findings: DirectorPolicyFindingV1[];
}

function buildVideoProject(args: BuildVideoArgs): VideoProject {
  const totalClaims = new Set(args.scenes.flatMap((scene) => scene.claimIds)).size;
  const limited = args.scenes.filter((scene) => Boolean(scene.notes)).length;
  const video: VideoProject = {
    id: args.id,
    projectId: args.project.id,
    title: args.title.trim() || `${args.project.productName} · 脚本`,
    mode: args.mode,
    stage: 'script_review',
    fps: 30,
    brief: { ...args.brief, durationSec: totalDuration(args.scenes) },
    scenes: args.scenes,
    directorMessages: [
      {
        id: `dm_${args.id.slice(-8)}`,
        role: 'assistant',
        text: args.findings.length
          ? `已生成 ${args.scenes.length} 个分镜、${totalClaims} 条声明，总时长 ${totalDuration(
              args.scenes,
            )} 秒。${args.findings.filter((item) => item.severity === 'auto_fixed').length} 处策略调整已自动完成${
              limited > 0 ? `，${limited} 个镜头保留了限定表述` : ''
            }。`
          : `已生成 ${args.scenes.length} 个分镜、${totalClaims} 条声明，总时长 ${totalDuration(
              args.scenes,
            )} 秒。`,
        at: args.now,
        generation: {
          id: `dgen_${args.id.slice(-8)}`,
          source: 'ai',
        },
      },
    ],
    scriptVersion: args.scriptVersion,
    createdAt: args.now,
    updatedAt: args.now,
    demo: true,
  };
  return videoProjectSchema.parse(video);
}
