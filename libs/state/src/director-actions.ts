import type { DirectorMessage } from '@asvs/domain';
import type { DirectorGenerationSummaryV1 } from '@asvs/domain/director';
import {
  totalDuration,

  type DirectorResult,
  type StudioSnapshot,
  type VideoProject,
} from '@asvs/domain';
import type { DirectorClientPort } from '@asvs/ports';
import { useStudioStore, type CreateVideoInput } from './studio-store';
import { useWorkspaceSyncStore } from './workspace-sync-store';
import { buildDirectorIdempotencyKey, getDirectorClient } from './director';

/**
 * Step 5E · the browser half of the director (docs/17 §10.1).
 *
 * Two rules shape everything here:
 *
 *  1. **The server owns the video.** On the AI path the browser never builds a
 *     storyboard: it sends intent + brief, and the compiled video that comes
 *     back is what gets stored. If the round trip fails for any reason the
 *     caller falls back to the existing synchronous rules draft, and the
 *     resulting message is labelled `rules_fallback`; nothing on this path is
 *     ever presented as AI output.
 *  2. **Availability is a fact, not a guess.** `getDirectorAvailability()`
 *     asks the server; an unconfigured deployment answers 503
 *     `director_not_configured` and the answer is `'rules'`. There is no
 *     optimistic "probably AI" state.
 */

export type DirectorSource = 'ai' | 'ai_test' | 'rules' | 'rules_fallback';

export interface DirectorAvailability {
  source: 'ai' | 'ai_test' | 'rules';
  /** Present only when the server has a director to describe. */
  model?: string;
  promptVersion?: string;
  synthetic?: boolean;
  /** Why the answer is `'rules'`, for the UI to say something true. */
  reason?: 'disabled' | 'not_configured' | 'encoding' | 'unreachable' | 'error';
}

const AVAILABILITY_TTL_MS = 60_000;
let availabilityCache: { at: number; value: DirectorAvailability } | null = null;

export function resetDirectorAvailabilityCache(): void {
  availabilityCache = null;
}

/**
 * docs/17 §10.1: sync must be on *and* the server must report a configured
 * model. Cached for 60 s so opening the director page does not hit `/health`
 * on every render; a `false` answer is cached exactly as long, because a
 * deployment does not grow a model mid-session except by restart.
 */
export async function getDirectorAvailability(
  options: { force?: boolean; now?: number } = {},
): Promise<DirectorAvailability> {
  const sync = useWorkspaceSyncStore.getState().config;
  if (!sync.enabled) return { source: 'rules', reason: 'disabled' };
  const now = options.now ?? Date.now();
  if (!options.force && availabilityCache && now - availabilityCache.at < AVAILABILITY_TTL_MS) {
    return availabilityCache.value;
  }
  let value: DirectorAvailability;
  try {
    const client = await getDirectorClient(sync.baseUrl);
    const health = await client.health();
    if (!health.configured) {
      value = { source: 'rules', reason: 'not_configured' };
    } else {
      value = {
        source: health.synthetic ? 'ai_test' : 'ai',
        model: health.model,
        promptVersion: health.promptVersions['director.plan'],
        synthetic: health.synthetic,
      };
    }
  } catch (error) {
    const code = (error as { code?: string }).code;
    value = {
      source: 'rules',
      reason: code === 'director_not_configured' ? 'not_configured' : code === 'api_unreachable' ? 'unreachable' : 'error',
    };
  }
  availabilityCache = { at: now, value };
  return value;
}

/** Test seam: no HTTP, no dynamic import. */
function clientFor(
  source: 'ai' | 'ai_test' | 'rules',
): Promise<DirectorClientPort> | null {
  if (source === 'rules') return null;
  return getDirectorClient(useWorkspaceSyncStore.getState().config.baseUrl);
}

// ── Workspace push ─────────────────────────────────────────────────────────

/**
 * The director reads the workspace **from the server** (that is the whole
 * trust model), so a dirty local workspace must be pushed first or the model
 * would plan from stale facts. A failed push is not fatal — the caller
 * degrades to the rules draft rather than planning from the wrong facts.
 */
async function ensureWorkspacePushed(timeoutMs = 10_000): Promise<boolean> {
  const store = useWorkspaceSyncStore;
  const phase = store.getState().phase;
  if (phase === 'synced') return true;
  // A disabled sync has no server workspace to be stale about; `connecting`
  // will be followed by a pull, so the facts are still in flight.
  if (phase === 'disabled' || phase === 'connecting') return true;
  // A conflict or a failed sync cannot be pushed automatically: the user has
  // to resolve it. Planning from local facts here would silently override the
  // remote workspace, so the caller degrades to the rules draft instead.
  if (phase === 'conflict' || phase === 'error') return false;
  store.getState().requestCommand('push');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const next = store.getState().phase;
    if (next === 'synced') return true;
    if (next === 'conflict' || next === 'error') return false;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return store.getState().phase === 'synced';
}

function currentRevision(): number {
  return useWorkspaceSyncStore.getState().remoteRevision ?? 0;
}

// ── Create ─────────────────────────────────────────────────────────────────

export interface CreateVideoWithDirectorInput extends CreateVideoInput {
  /** Test seam: force a source instead of asking `/health`. */
  availability?: DirectorAvailability['source'];
}

export interface CreateVideoWithDirectorResult {
  /** `null` when even the rules draft could not be built. */
  videoId: string | null;
  source: DirectorSource;
  generation?: DirectorGenerationSummaryV1;
  /** Set when the AI path failed; the caller shows it verbatim. */
  fallbackReason?: string;
}

function generationMessage(generation: DirectorGenerationSummaryV1): DirectorMessage {
  return {
    id: `dm_${generation.id}`,
    role: 'assistant',
    text:
      generation.outcome === 'fallback_required'
        ? 'AI 导演本次输出未通过校验，已回退到规则草案，需人工确认。'
        : `AI 导演已根据 ${generation.attempts} 次尝试（修复 ${generation.repairCount} 次）生成脚本。`,
    at: generation.createdAt,
    generation: {
      id: generation.id,
      source: generation.synthetic ? 'ai_test' : 'ai',
      model: generation.model,
      promptVersion: generation.promptVersion,
    },
  };
}

/**
 * docs/17 §10.1 — the wizard's create path.
 *
 * The AI branch is deliberately *not* wrapped in a try/catch that hides the
 * error: a failure means the rules draft is used and the result says
 * `rules_fallback` with the reason. A caller that showed "AI generated" here
 * would be lying, which is the one thing 5E forbids.
 */
export async function createVideoWithDirector(
  input: CreateVideoWithDirectorInput,
): Promise<CreateVideoWithDirectorResult> {
  const store = useStudioStore.getState();
  const availability = input.availability ?? (await getDirectorAvailability()).source;

  if (availability === 'rules') {
    return { videoId: store.createVideo(input), source: 'rules' };
  }

  const pushed = await ensureWorkspacePushed();
  if (!pushed) {
    return {
      videoId: store.createVideo(input),
      source: 'rules_fallback',
      fallbackReason: '工作区未能同步到服务器，已使用规则草案。',
    };
  }

  try {
    const client = await clientFor(availability);
    if (!client) throw new Error('director client unavailable');
    const response = await client.createPlan(
      useWorkspaceSyncStore.getState().config.workspaceId,
      {
        projectId: input.projectId,
        videoTitle: input.title,
        mode: input.mode,
        brief: input.brief,
        baseRevision: currentRevision(),
      },
      buildDirectorIdempotencyKey('plan', input.projectId),
    );
    if (!response.video) {
      return {
        videoId: store.createVideo(input),
        source: 'rules_fallback',
        generation: response.generation,
        fallbackReason: response.generation.fallbackReason ?? 'AI 导演未返回可用的视频。',
      };
    }
    const video = insertDirectorVideo(response.video, response.generation);
    return { videoId: video, source: availability, generation: response.generation };
  } catch (error) {
    return {
      videoId: store.createVideo(input),
      source: 'rules_fallback',
      fallbackReason:
        (error as { message?: string }).message ?? '调用 AI 导演失败，已使用规则草案。',
    };
  }
}

/**
 * Inserts a compiled video into the store and records the same activity the
 * rules path records. Kept next to the action (rather than in the store) so
 * the store stays free of a director dependency: the store is imported by the
 * rules path, which must keep working with the director chunk never loaded.
 */
function insertDirectorVideo(
  compiled: VideoProject,
  generation: DirectorGenerationSummaryV1,
): string {
  const video: VideoProject = {
    ...compiled,
    directorMessages: [...compiled.directorMessages, generationMessage(generation)],
  };
  useStudioStore.setState((current) => ({
    videos: [video, ...current.videos],
    activity: [
      {
        id: `act_${generation.id}`,
        at: generation.createdAt,
        projectId: video.projectId,
        videoId: video.id,
        kind: 'video' as const,
        title: `创建视频「${video.title}」`,
        detail: `${video.scenes.length} 个镜头 / ${totalDuration(video.scenes)} 秒 · ${generation.synthetic ? '测试模型' : 'AI 导演'} · 等待脚本确认`,
      },
      ...current.activity,
    ].slice(0, 80),
  }));
  return video.id;
}

// ── Command ────────────────────────────────────────────────────────────────

export interface RemoteCommandOptions {
  videoId: string;
  command: string;
  focusSceneId?: string;
  availability?: DirectorAvailability['source'];
}

/**
 * docs/17 §10.1: called by `studio-store.sendDirectorCommand` after its 650 ms
 * think delay. `null` means "use the local interpreter" — the rules path is
 * still the fallback, not a deprecated branch.
 */
export async function sendDirectorCommandRemote(
  options: RemoteCommandOptions,
): Promise<DirectorResult | null> {
  const availability = options.availability ?? (await getDirectorAvailability()).source;
  if (availability === 'rules') return null;
  const state = useStudioStore.getState();
  const video = state.videos.find((item) => item.id === options.videoId);
  if (!video) return null;
  if (!(await ensureWorkspacePushed())) return null;

  const client = await clientFor(availability);
  if (!client) return null;
  const response = await client.sendCommand(
    useWorkspaceSyncStore.getState().config.workspaceId,
    {
      videoId: options.videoId,
      command: options.command,
      ...(options.focusSceneId ? { focusSceneId: options.focusSceneId } : {}),
      baseRevision: currentRevision(),
    },
    buildDirectorIdempotencyKey('command', options.videoId),
  );
  const result = response.result;
  // No `result` means the model answered a question or the compiler refused;
  // the generation carries the reply either way.
  if (!result) {
    const message = generationMessage(response.generation);
    useStudioStore.setState((current) => ({
      videos: current.videos.map((item) =>
        item.id === options.videoId
          ? { ...item, directorMessages: [...item.directorMessages, message] }
          : item,
      ),
    }));
    return null;
  }
  return {
    intent: result.intent,
    recognized: result.intent !== 'refuse',
    reply: result.reply,
    changes: result.changes,
    video: {
      ...result.video,
      directorMessages: [...result.video.directorMessages, generationMessage(response.generation)],
    },
  };
}

// ── Helpers shared with the UI ─────────────────────────────────────────────

export { directorSourceLabel } from './director-source';

/** A snapshot of the store the director actions read from, for tests. */
export function selectDirectorSnapshot(): StudioSnapshot | null {
  const state = useStudioStore.getState();
  return {
    projects: state.projects,
    features: state.features,
    claims: state.claims,
    evidence: state.evidence,
    pullRequests: state.pullRequests,
    releases: state.releases,
    suggestions: state.suggestions,
    assets: state.assets,
    templates: state.templates,
    videos: state.videos,
    runs: state.runs,
    exports: state.exports,
    activity: state.activity,
  };
}
