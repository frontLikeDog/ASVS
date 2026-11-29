import { type DirectorCommandDraftV1, type DirectorDraftSceneV1, type DirectorDraftV1, type DirectorPolicyFindingV1 } from '@asvs/domain/director';
import type {
  Claim,
  ClaimPublishEligibility,

  Feature,
  VideoBrief,
} from '@asvs/domain';
import { resolveClaimPublishEligibility } from '@asvs/domain';
import { LAUNCHED_OVERCLAIM_PATTERN, LIMITATION_PATTERN } from '../qa/fact-content-qa';
import { claimStatementSpine, scrubText } from './text-utils';

/**
 * Guard-rail policy for drafts (docs/17 §7).
 *
 * Runs *before* compilation, on the draft alone. Every rule is either:
 *  - a blocker: the draft is sent back for a repair; if repairs run out the
 *    generation falls back to the rules draft (E2 — an overclaim can never be
 *    delivered, no matter what the model keeps saying);
 *  - auto-fixed: the compiler deterministically corrects it and records a
 *    finding (e.g. an ineligible `real_demo` becomes `motion`);
 *  - a warning: delivered, but the scene is marked for review.
 *
 * The overclaim and limitation regexes are imported from `fact-content-qa.ts`,
 * the same module `qa_final` uses, so 5D and 5E can never drift apart. The
 * tests assert that with `toBe`.
 */

export type PolicyVerdict = 'blocker' | 'auto_fixed' | 'warning';

export interface PolicyContext {
  brief: VideoBrief;
  /** Only features the brief selected; ids outside this set are unknown. */
  features: Feature[];
  /** Claims belonging to those features. */
  claims: Claim[];
  /** For command drafts: the ids of scenes that already exist. */
  existingSceneIds?: Set<string>;
  /** For command drafts: the source video, so unknown scene ids are detectable. */
  commandDraft?: boolean;
}

export interface PolicyResult {
  /** Blockers only: these stop delivery until repaired. */
  blockers: DirectorPolicyFindingV1[];
  /** Findings the compiler is expected to act on. */
  autoFixed: DirectorPolicyFindingV1[];
  warnings: DirectorPolicyFindingV1[];
  /** True when any rule fired as a blocker. */
  blocked: boolean;
}

interface SceneTextBundle {
  title: string;
  narration: string;
  caption: string;
  all: string;
}

function sceneText(scene: DirectorDraftSceneV1): SceneTextBundle {
  const title = scrubText(scene.title);
  const narration = scrubText(scene.narration);
  const caption = scrubText(scene.caption);
  return { title, narration, caption, all: `${title}\n${narration}\n${caption}` };
}

function claimMap(claims: Claim[]): Map<string, Claim> {
  return new Map(claims.map((claim) => [claim.id, claim]));
}

export function eligibilityOf(claim: Claim): ClaimPublishEligibility {
  return resolveClaimPublishEligibility(claim);
}

/**
 * Rule `director.overclaim`.
 *
 * A scene may contain "已上线 / 全量可用" only when it cites at least one claim
 * and *every* claim it cites is publishable. Framing scenes (hook / CTA) may
 * never contain those words: they carry no claims and therefore no evidence.
 */
export function overclaims(text: string, scene: DirectorDraftSceneV1, claims: Map<string, Claim>): boolean {
  if (!LAUNCHED_OVERCLAIM_PATTERN.test(text)) return false;
  if (scene.role === 'hook' || scene.role === 'cta') return true;
  if (scene.claimIds.length === 0) return true;
  return scene.claimIds.some((claimId) => {
    const claim = claims.get(claimId);
    return !claim || eligibilityOf(claim) !== 'publishable';
  });
}

/** Rule `director.blocked_claim_asserted`: verbatim restatement without a qualifier. */
export function assertsBlockedClaim(
  text: string,
  scene: DirectorDraftSceneV1,
  claims: Map<string, Claim>,
): Claim[] {
  const offenders: Claim[] = [];
  for (const claimId of scene.claimIds) {
    const claim = claims.get(claimId);
    if (!claim) continue;
    if (eligibilityOf(claim) === 'publishable') continue;
    const spine = claimStatementSpine(claim.statement);
    if (spine.length < 8) continue;
    if (!text.includes(spine)) continue;
    if (LIMITATION_PATTERN.test(text)) continue;
    offenders.push(claim);
  }
  return offenders;
}

const NUMBER_PATTERN = /\d+(?:[.,]\d+)?\s*(?:%|％|倍|万|亿|x|X)/g;

/** Rule `director.unsupported_number`: a metric no fact backs. */
export function unsupportedNumbers(text: string, features: Feature[], claims: Claim[]): string[] {
  const corpus = [
    ...features.map((feature) => `${feature.name} ${feature.summary}`),
    ...claims.map((claim) => claim.statement),
  ].join('\n');
  const found = new Set<string>();
  for (const match of text.matchAll(NUMBER_PATTERN)) {
    const value = match[0].replace(/\s+/g, '');
    if (!corpus.includes(value)) found.add(value);
  }
  return [...found];
}

/** Rule `director.narration_too_long`: 5B would extend the scene. */
export function narrationTooLong(narration: string, durationSec: number, language: string): boolean {
  const text = scrubText(narration);
  if (!text) return false;
  if (language === 'en-US') {
    const words = text.split(/\s+/).filter(Boolean).length;
    return words > durationSec * 2.8;
  }
  return [...text].length > durationSec * 5;
}

function finding(
  ruleId: string,
  severity: PolicyVerdict,
  message: string,
  extra: Partial<DirectorPolicyFindingV1> = {},
): DirectorPolicyFindingV1 {
  return { ruleId, severity, message, ...extra };
}

interface EvaluateScenesOptions {
  context: PolicyContext;
  claims: Map<string, Claim>;
  featuresById: Map<string, Feature>;
  /** Command drafts may reuse scene ids from the source video. */
  knownSceneIds?: Set<string>;
}

function evaluateScenes(
  scenes: DirectorDraftSceneV1[],
  options: EvaluateScenesOptions,
): PolicyResult {
  const blockers: DirectorPolicyFindingV1[] = [];
  const autoFixed: DirectorPolicyFindingV1[] = [];
  const warnings: DirectorPolicyFindingV1[] = [];
  const { context, claims, featuresById } = options;
  const banned = context.brief.bannedPhrases
    .map((phrase) => phrase.trim())
    .filter((phrase) => phrase.length > 0);

  for (const scene of scenes) {
    const text = sceneText(scene);
    const sceneRef = { sceneRef: scene.ref };

    // ── Identity / reference rules ─────────────────────────────────────
    if (scene.featureId && !featuresById.has(scene.featureId)) {
      blockers.push(
        finding('director.unknown_feature', 'blocker', '引用了不在本次简报范围内的功能。', {
          ...sceneRef,
          featureId: scene.featureId,
        }),
      );
    }
    for (const claimId of scene.claimIds) {
      const claim = claims.get(claimId);
      if (!claim) {
        blockers.push(
          finding('director.unknown_claim', 'blocker', '引用了事实信封中不存在的声明。', {
            ...sceneRef,
            claimId,
          }),
        );
        continue;
      }
      if (scene.featureId && claim.featureId !== scene.featureId) {
        blockers.push(
          finding('director.claim_feature_mismatch', 'blocker', '声明的所属功能与镜头引用的功能不一致。', {
            ...sceneRef,
            claimId,
            featureId: scene.featureId,
          }),
        );
      }
    }
    for (const existingId of scene.existingSceneId ? [scene.existingSceneId] : []) {
      if (options.knownSceneIds && !options.knownSceneIds.has(existingId)) {
        blockers.push(
          finding('director.unknown_scene', 'blocker', '引用了不存在的原镜头。', {
            ...sceneRef,
            sceneId: existingId,
          }),
        );
      }
    }

    // ── Fact rules ─────────────────────────────────────────────────────
    if (overclaims(text.all, scene, claims)) {
      blockers.push(
        finding(
          'director.overclaim',
          'blocker',
          '文案出现「已上线 / 全量可用」类表述，但镜头没有全部可发布的声明支撑。',
          sceneRef,
        ),
      );
    }
    for (const claim of assertsBlockedClaim(text.all, scene, claims)) {
      blockers.push(
        finding(
          'director.blocked_claim_asserted',
          'blocker',
          '文案逐字复述了不可发布的声明，且没有限定词。',
          { ...sceneRef, claimId: claim.id },
        ),
      );
    }
    for (const phrase of banned) {
      if (text.all.includes(phrase)) {
        blockers.push(
          finding('director.banned_phrase', 'blocker', '文案包含简报中明确禁用的措辞。', sceneRef),
        );
      }
    }
    if (!scrubText(scene.narration)) {
      blockers.push(finding('director.empty_narration', 'blocker', '镜头旁白为空。', sceneRef));
    }

    // ── Auto-fixable ───────────────────────────────────────────────────
    const needsQualification = scene.claimIds.some((claimId) => {
      const claim = claims.get(claimId);
      return claim !== undefined && eligibilityOf(claim) !== 'publishable';
    });
    if (needsQualification && !LIMITATION_PATTERN.test(text.caption)) {
      autoFixed.push(
        finding(
          'director.missing_qualification',
          'auto_fixed',
          '镜头引用了尚未核验的声明，字幕将由编译器补充限定表述。',
          sceneRef,
        ),
      );
    }
    if (scene.visualType === 'real_demo') {
      const feature = scene.featureId ? featuresById.get(scene.featureId) : undefined;
      const notEligible =
        !feature ||
        !feature.demoRoute.trim() ||
        feature.status === 'stale' ||
        !context.brief.useRealCapture ||
        scene.claimIds.length === 0 ||
        scene.claimIds.some((claimId) => {
          const claim = claims.get(claimId);
          if (!claim) return true;
          return eligibilityOf(claim) !== 'publishable' || claim.status !== 'verified';
        });
      if (notEligible) {
        autoFixed.push(
          finding(
            'director.real_demo_not_eligible',
            'auto_fixed',
            '真实录屏条件未全部满足，该镜头将由编译器降为动效。',
            sceneRef,
          ),
        );
      }
    }

    // ── Warnings ───────────────────────────────────────────────────────
    if (narrationTooLong(scene.narration, scene.durationSec, context.brief.language)) {
      warnings.push(
        finding('director.narration_too_long', 'warning', '旁白可能超过镜头时长，配音时会拉长该镜头。', sceneRef),
      );
    }
    const numbers = unsupportedNumbers(text.all, context.features, context.claims);
    if (numbers.length > 0) {
      warnings.push(
        finding(
          'director.unsupported_number',
          'warning',
          `文案中的数字在事实中没有出处：${numbers.slice(0, 3).join('、')}。`,
          sceneRef,
        ),
      );
    }
  }

  return { blockers, autoFixed, warnings, blocked: blockers.length > 0 };
}

/** Evaluates a plan draft. */
export function evaluatePlanDraft(draft: DirectorDraftV1, context: PolicyContext): PolicyResult {
  const claims = claimMap(context.claims);
  const featuresById = new Map(context.features.map((feature) => [feature.id, feature]));
  return evaluateScenes(draft.scenes, { context, claims, featuresById });
}

/** Evaluates a command draft. */
export function evaluateCommandDraft(
  draft: DirectorCommandDraftV1,
  context: PolicyContext,
): PolicyResult {
  if (!draft.scenes) return { blockers: [], autoFixed: [], warnings: [], blocked: false };
  const claims = claimMap(context.claims);
  const featuresById = new Map(context.features.map((feature) => [feature.id, feature]));
  return evaluateScenes(draft.scenes, {
    context,
    claims,
    featuresById,
    ...(context.existingSceneIds ? { knownSceneIds: context.existingSceneIds } : {}),
  });
}

/**
 * Builds a `PolicyContext` for a command request: the video's features form
 * the closed world, and the video's own scenes are the only legal
 * `existingSceneId` values.
 */
export function commandPolicyContext(
  brief: VideoBrief,
  features: Feature[],
  claims: Claim[],
  existingSceneIds: string[],
): PolicyContext {
  const featureIds = new Set(brief.featureIds);
  const selected = features.filter((feature) => featureIds.has(feature.id));
  return {
    brief,
    features: selected,
    claims: claims.filter((claim) => featureIds.has(claim.featureId)),
    existingSceneIds: new Set(existingSceneIds),
    commandDraft: true,
  };
}

export { LAUNCHED_OVERCLAIM_PATTERN, LIMITATION_PATTERN };
