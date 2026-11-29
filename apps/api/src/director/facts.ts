import type {
  Asset,
  Claim,
  ClaimPublishEligibility,
  Feature,
  Project,
  VideoBrief,
  VideoProject,
} from '@asvs/domain';
import { resolveClaimPublishEligibility, stableStringify } from '@asvs/domain';
import { scrubAndScan } from './sanitize';

/**
 * Builds the *only* thing a model ever sees: a minimal facts envelope derived
 * from the server's SQLite workspace plus the request's brief.
 *
 * Deliberate omissions (docs/17 §5.2 layer 3): no URLs, source paths, commit
 * SHAs, PR bodies, evidence details or asset ids. `demoRouteAvailable` is a
 * boolean, not the route. Material counts are numbers. Every string leaf is
 * sanitised and secret-scanned by `sanitizeFactsObject` before it can be
 * embedded, so `envelope` here is already safe to serialise.
 */

export type AllowedPhrasing = 'may_state_as_available' | 'must_qualify' | 'must_not_claim';

export function allowedPhrasingFor(eligibility: ClaimPublishEligibility): AllowedPhrasing {
  if (eligibility === 'publishable') return 'may_state_as_available';
  if (eligibility === 'needs_qualification') return 'must_qualify';
  return 'must_not_claim';
}

export interface FactClaim {
  id: string;
  featureId: string;
  statement: string;
  guidance?: string;
  allowedPhrasing: AllowedPhrasing;
}

export interface FactFeature {
  id: string;
  name: string;
  summary: string;
  category: string;
  demoRouteAvailable: boolean;
  claims: FactClaim[];
}

export interface FactsEnvelope {
  schemaVersion: '1';
  task: 'plan' | 'command';
  language: 'zh-CN' | 'en-US';
  product: { name: string; description: string };
  brief: {
    objective: string;
    audience: string;
    cta: string;
    durationSec: number;
    tone: string;
    style: string;
    featureIds: string[];
    useRealCapture: boolean;
    useGeneratedVisuals: boolean;
    bannedPhrases: string[];
  };
  features: FactFeature[];
  assets: { captureCount: number; bRollCount: number; generatedCount: number };
  currentScenes?: Array<{
    id: string;
    order: number;
    role: string;
    title: string;
    intent: string;
    narration: string;
    caption: string;
    visualType: string;
    durationSec: number;
    featureId?: string;
    claimIds: string[];
  }>;
  command?: string;
  focusSceneId?: string;
}

export interface FactsBuildResult {
  envelope: FactsEnvelope;
  /** Digest of the cleaned envelope; the audit row's `input_digest`. */
  digest: string;
  /** Secrets replaced while sanitising; count + rule ids only. */
  redactedCount: number;
  redactedRuleIds: string[];
  /** Number of claims by effective eligibility, for health/debug. */
  claimCounts: Record<ClaimPublishEligibility, number>;
}

export interface BuildPlanFactsInput {
  task: 'plan';
  project: Project;
  brief: VideoBrief;
  features: Feature[];
  claims: Claim[];
  assets: Asset[];
}

export interface BuildCommandFactsInput {
  task: 'command';
  project: Project;
  video: VideoProject;
  features: Feature[];
  claims: Claim[];
  assets: Asset[];
  command: string;
  focusSceneId?: string;
}

export type BuildFactsInput = BuildPlanFactsInput | BuildCommandFactsInput;

/** Only features the brief selected may appear in the envelope. */
function selectedFeatures(features: Feature[], brief: VideoBrief): Feature[] {
  const ids = new Set(brief.featureIds);
  return features.filter((feature) => ids.has(feature.id));
}

function factsForClaim(claim: Claim): FactClaim {
  const eligibility = resolveClaimPublishEligibility(claim);
  return {
    id: claim.id,
    featureId: claim.featureId,
    statement: claim.statement,
    ...(claim.guidance ? { guidance: claim.guidance } : {}),
    allowedPhrasing: allowedPhrasingFor(eligibility),
  };
}

function factsForFeature(feature: Feature, claims: Claim[]): FactFeature {
  return {
    id: feature.id,
    name: feature.name,
    summary: feature.summary,
    category: feature.category,
    demoRouteAvailable: Boolean(feature.demoRoute && feature.demoRoute.trim()),
    claims: claims.filter((claim) => claim.featureId === feature.id).map(factsForClaim),
  };
}

function assetCounts(assets: Asset[], projectId: string): FactsEnvelope['assets'] {
  const projectAssets = assets.filter((asset) => asset.projectId === projectId);
  return {
    captureCount: projectAssets.filter((asset) => asset.kind === 'capture').length,
    bRollCount: projectAssets.filter((asset) => asset.kind === 'b-roll').length,
    generatedCount: projectAssets.filter(
      (asset) => asset.kind === 'image' || asset.description.includes('生成'),
    ).length,
  };
}

function currentScenesFor(video: VideoProject): NonNullable<FactsEnvelope['currentScenes']> {
  return [...video.scenes]
    .sort((a, b) => a.order - b.order)
    .map((scene) => ({
      id: scene.id,
      order: scene.order,
      role: scene.visualType === 'title' ? 'hook' : scene.visualType === 'cta' ? 'cta' : 'feature',
      title: scene.title,
      intent: scene.intent,
      narration: scene.narration,
      caption: scene.caption,
      visualType: scene.visualType,
      durationSec: scene.durationSec,
      ...(scene.featureId ? { featureId: scene.featureId } : {}),
      claimIds: [...scene.claimIds],
    }));
}

/**
 * Builds and sanitises the envelope. The returned `envelope` is the exact
 * value embedded into the prompt. Random nonce / canary are added by the
 * prompt layer, not here, so the digest is stable for identical facts.
 */
export function buildFacts(input: BuildFactsInput): FactsBuildResult {
  const brief = input.task === 'plan' ? input.brief : input.video.brief;
  const selected = selectedFeatures(input.features, brief);
  const claimCounts: Record<ClaimPublishEligibility, number> = {
    publishable: 0,
    needs_qualification: 0,
    blocked_unverified: 0,
    blocked_stale: 0,
    blocked_rejected: 0,
  };
  const claimIds = new Set(selected.flatMap((feature) => feature.claimIds));
  for (const claim of input.claims) {
    if (!claimIds.has(claim.id)) continue;
    claimCounts[resolveClaimPublishEligibility(claim)] += 1;
  }

  const rawEnvelope: FactsEnvelope = {
    schemaVersion: '1',
    task: input.task,
    language: brief.language,
    product: { name: input.project.productName, description: input.project.description },
    brief: {
      objective: brief.objective,
      audience: brief.audience,
      cta: brief.cta,
      durationSec: brief.durationSec,
      tone: brief.tone,
      style: brief.style,
      featureIds: [...brief.featureIds],
      useRealCapture: brief.useRealCapture,
      useGeneratedVisuals: brief.useGeneratedVisuals,
      bannedPhrases: [...brief.bannedPhrases],
    },
    features: selected.map((feature) => factsForFeature(feature, input.claims)),
    assets: assetCounts(input.assets, input.project.id),
    ...(input.task === 'command'
      ? {
          currentScenes: currentScenesFor(input.video),
          command: input.command,
          ...(input.focusSceneId ? { focusSceneId: input.focusSceneId } : {}),
        }
      : {}),
  };

  // Per-field limits (docs/17 §5.2 layer 5). A statement stays short enough to
  // compare verbatim with output copy; a summary is only descriptive context.
  const sanitized = scrubAndScan(rawEnvelope, {
    defaultMax: 400,
    maxByKey: {
      name: 80,
      summary: 400,
      description: 400,
      statement: 240,
      guidance: 200,
      objective: 300,
      audience: 200,
      cta: 200,
      command: 500,
      title: 80,
      intent: 120,
      narration: 320,
      caption: 120,
      category: 60,
      bannedPhrases: 80,
    },
  });
  return {
    envelope: sanitized.value,
    digest: stableStringify(sanitized.value),
    redactedCount: sanitized.redactedCount,
    redactedRuleIds: sanitized.redactedRuleIds,
    claimCounts,
  };
}

/**
 * Digest of a cleaned envelope. Named separately so the service can hash the
 * same bytes the prompt embedded.
 */
export function factsDigest(envelope: FactsEnvelope): string {
  return stableStringify(envelope);
}
