import { Clock, GitBranch, Inbox, MessageSquare, Network } from 'lucide-react';
import type { SwarmToolSummaryInfo } from '../../lib/agySwarmModel';
import { useT } from '../../i18n/store';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/15-agy-swarm.css');
}

export interface SwarmToolSummaryProps {
  info: SwarmToolSummaryInfo;
  itemId: string;
  onOpenSwarm?: () => void;
}

const TOOL_ICON = {
  swarm: Network,
  post_message: MessageSquare,
  read_board: Inbox,
  swarm_wait: Clock,
  invoke_subagent: GitBranch,
};

/**
 * Compact transcript summary row for AGY Swarm & subagent tool invocations.
 * Clicking the inline button opens the right-side Orchestration Inspector.
 */
export function SwarmToolSummary({
  info,
  itemId,
  onOpenSwarm,
}: SwarmToolSummaryProps) {
  const { t } = useT();
  const Glyph = TOOL_ICON[info.toolName];
  const label =
    info.toolName === 'swarm'
      ? info.action
        ? t('swarm.tool.swarmAction', { action: info.action })
        : t('swarm.tool.swarm')
      : info.toolName === 'post_message'
        ? t('swarm.tool.postMessage')
        : info.toolName === 'read_board'
          ? t('swarm.tool.readBoard')
          : info.toolName === 'swarm_wait'
            ? t('swarm.tool.swarmWait')
            : t('swarm.tool.invokeSubagent');

  return (
    <details
      className={`item-row item-row--detail tool-usage swarm-tool-row${
        info.isWait ? ' swarm-tool-row--wait' : ''
      }`}
      data-item-id={itemId}
      data-swarm-tool={info.toolName}
    >
      <summary>
        <Glyph size={14} aria-hidden="true" className="summary-icon" />
        <span className="detail-label">{label}</span>
        {info.target ? (
          <code className="swarm-tool-row__target">{info.target}</code>
        ) : null}
        {info.sinceSeq !== null ? (
          <code className="swarm-tool-row__target">
            {t('swarm.tool.sinceSeq', { seq: info.sinceSeq })}
          </code>
        ) : null}
        {info.preview ? (
          <span className="swarm-tool-row__preview">{info.preview}</span>
        ) : null}
        {onOpenSwarm ? (
          <button
            type="button"
            className="swarm-tool-row__open"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onOpenSwarm();
            }}
          >
            {t('swarm.tool.openBoard')}
          </button>
        ) : null}
        <span
          className={`tool-status-dot tool-status-dot--${info.statusTone}`}
          title={info.statusLabel ?? t('console.item.toolUnknown')}
          aria-label={info.statusLabel ?? t('console.item.toolUnknown')}
        />
      </summary>
      <div className="detail-body tool-usage-body">
        {info.argumentsBody ? (
          <div className="detail-section">
            <div className="detail-section-label">{t('console.item.arguments')}</div>
            <pre className="detail-pre">{info.argumentsBody}</pre>
          </div>
        ) : null}
        {info.outputBody ? (
          <div className="detail-section">
            <div className="detail-section-label">{t('console.item.result')}</div>
            <pre className="tool-output">{info.outputBody}</pre>
          </div>
        ) : info.argumentsBody ? null : (
          <div className="detail-empty">{t('console.item.noArguments')}</div>
        )}
      </div>
    </details>
  );
}
