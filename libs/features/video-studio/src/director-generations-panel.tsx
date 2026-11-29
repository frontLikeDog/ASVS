import { useEffect, useState } from 'react';
import { formatRelativeTime } from '@asvs/domain';
import type { DirectorGenerationSummaryV1 } from '@asvs/domain/director';
import { Badge, Panel, PanelHeader, cn } from '@asvs/ui';
import { getDirectorAvailability } from '@asvs/state/director-actions';
import { getDirectorClient } from '@asvs/state/director';
import { useWorkspaceSyncStore } from '@asvs/state';

/**
 * docs/17 §10.2 · 「生成记录」— loaded only when opened (`React.lazy` in
 * `director-page.tsx`), so the 5E contract and its Zod schemas stay out of the
 * director page's own chunk until a reviewer asks for the audit trail.
 *
 * Everything shown here is copied from the server's audit row verbatim. In
 * particular a missing `costMicroUsd` is rendered as 「供应商未回报」 and never
 * as `$0.00`: an unknown cost that looks like zero is a lie about spending.
 */

const OUTCOME_LABEL: Record<DirectorGenerationSummaryV1['outcome'], string> = {
  generated: '已生成',
  repaired: '修复后生成',
  fallback_required: '需人工确认',
};

const OUTCOME_TONE: Record<DirectorGenerationSummaryV1['outcome'], 'success' | 'warn' | 'danger'> = {
  generated: 'success',
  repaired: 'warn',
  fallback_required: 'danger',
};

function sourceOf(generation: DirectorGenerationSummaryV1): string {
  if (generation.synthetic) return '测试模型（非真实 AI）';
  return generation.outcome === 'fallback_required' ? 'AI 未通过校验' : '真实 AI';
}

function costOf(generation: DirectorGenerationSummaryV1): string {
  if (generation.costStatus === 'not_billed') return '未计费';
  if (generation.costStatus === 'unknown' || generation.costMicroUsd === undefined) {
    return '供应商未回报';
  }
  return `$${(generation.costMicroUsd / 1_000_000).toFixed(4)}`;
}

export function DirectorGenerationsPanel({ videoId }: { videoId: string }) {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; generations: DirectorGenerationSummaryV1[] }
    | { status: 'offline' }
    | { status: 'error'; message: string }
  >({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const availability = await getDirectorAvailability();
        if (availability.source === 'rules') {
          if (!cancelled) setState({ status: 'offline' });
          return;
        }
        const client = await getDirectorClient(useWorkspaceSyncStore.getState().config.baseUrl);
        const generations = await client.listGenerations(
          useWorkspaceSyncStore.getState().config.workspaceId,
          videoId,
        );
        if (!cancelled) setState({ status: 'ready', generations });
      } catch (error) {
        if (!cancelled) {
          setState({
            status: 'error',
            message: error instanceof Error ? error.message : '无法读取生成记录。',
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [videoId]);

  return (
    <Panel>
      <PanelHeader
        title="生成记录"
        description="每次模型调用的审计摘要；不含提示词与原始输出"
      />
      <div className="px-3.5 pb-3.5">
        {state.status === 'loading' ? (
          <p className="text-[10px] text-faint">正在读取…</p>
        ) : state.status === 'offline' ? (
          <p className="text-[10px] leading-4 text-faint">
            当前使用规则草案，没有模型调用记录。配置 AI 导演后，这里会列出每一次生成。
          </p>
        ) : state.status === 'error' ? (
          <p className="text-[10px] leading-4 text-danger">{state.message}</p>
        ) : state.generations.length === 0 ? (
          <p className="text-[10px] leading-4 text-faint">这个视频还没有 AI 生成记录。</p>
        ) : (
          <ol className="space-y-2">
            {state.generations.map((generation) => (
              <li key={generation.id} className="rounded-md border border-line bg-raised/30 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <Badge tone={OUTCOME_TONE[generation.outcome]}>
                      {OUTCOME_LABEL[generation.outcome]}
                    </Badge>
                    <span className="text-[9px] text-faint">{sourceOf(generation)}</span>
                  </div>
                  <span className="text-[8.5px] text-faint">{formatRelativeTime(generation.createdAt)}</span>
                </div>
                <dl className="mt-1.5 grid grid-cols-2 gap-x-2 gap-y-0.5 text-[9px] text-muted">
                  <dt className="text-faint">模型</dt>
                  <dd className="truncate" title={generation.model}>{generation.model}</dd>
                  <dt className="text-faint">提示词</dt>
                  <dd>{generation.promptId} · v{generation.promptVersion}</dd>
                  <dt className="text-faint">尝试 / 修复</dt>
                  <dd>{generation.attempts} / {generation.repairCount}</dd>
                  <dt className="text-faint">Token</dt>
                  <dd>
                    {generation.inputTokens ?? '—'} 入 / {generation.outputTokens ?? '—'} 出
                  </dd>
                  <dt className="text-faint">费用</dt>
                  <dd className={cn(generation.costStatus === 'unknown' && 'text-warning')}>
                    {costOf(generation)}
                  </dd>
                </dl>
                {generation.findings.length > 0 ? (
                  <p className="mt-1.5 border-t border-line/70 pt-1.5 text-[8.5px] leading-4 text-faint">
                    校验发现 {generation.findings.length} 项：
                    {generation.findings.map((finding) => finding.ruleId).join('、')}
                  </p>
                ) : null}
                {generation.fallbackReason ? (
                  <p className="mt-1 text-[8.5px] text-danger">降级原因：{generation.fallbackReason}</p>
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </div>
    </Panel>
  );
}

export default DirectorGenerationsPanel;
