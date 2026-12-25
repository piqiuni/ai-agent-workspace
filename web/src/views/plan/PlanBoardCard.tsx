import * as React from 'react';
import {
  Activity,
  ArrowRight,
  CheckSquare,
  Clock,
  FileCode2,
  GitBranch,
  GitPullRequest,
  Play,
  Square,
} from 'lucide-react';
import type { WorkItem, WorkItemStatus } from '../../lib/api';
import type { PmRunView } from '../../lib/api/types/pmRuns';
import { formatAbsoluteTimestamp, formatRelative } from '../../lib/format';
import { useT } from '../../i18n/store';
import { TASK_STATUSES } from './tasks/model';
import {
  extractItemLinkSignal,
  getQuickNextStatus,
  runStateTone,
} from './planProgressStats';

export interface PlanBoardCardProps {
  item: WorkItem;
  hasConflict: boolean;
  latestRun?: PmRunView | null;
  onUpdateStatus: (ref: string, status: WorkItemStatus) => Promise<void>;
  onToggleDod: (ref: string, dodIndex: number, checked: boolean) => Promise<void>;
  onSelectItem?: (item: WorkItem) => void;
  onStartWorkItem?: (item: WorkItem) => void;
}

const MAX_VISIBLE_LABELS = 3;

export function PlanBoardCard({
  item,
  hasConflict,
  latestRun = null,
  onUpdateStatus,
  onToggleDod,
  onSelectItem,
  onStartWorkItem,
}: PlanBoardCardProps) {
  const { t } = useT();
  const dodDone = item.dod.filter((entry) => entry.checked).length;
  const linkSignal = extractItemLinkSignal(item, latestRun);
  const nextStatus = getQuickNextStatus(item.status);
  const labels = item.labels ?? [];
  const visibleLabels = labels.slice(0, MAX_VISIBLE_LABELS);
  const hiddenLabelCount = Math.max(0, labels.length - visibleLabels.length);
  const updatedRelative = item.updatedAt > 0 ? formatRelative(item.updatedAt) : '';
  const updatedAbsolute = item.updatedAt > 0 ? formatAbsoluteTimestamp(item.updatedAt) : '';
  const showGithubIssue = Boolean(item.githubIssue && item.githubIssue !== item.ref);
  const phaseLabel = item.phase ?? item.milestoneRef ?? null;

  return (
    <article
      className={`plan-card${hasConflict ? ' plan-card--conflict' : ''}${
        item.status === 'blocked' ? ' plan-card--blocked' : ''
      }`}
      data-plan-card={item.ref}
    >
      <div className="plan-card-top">
        <button
          type="button"
          className="plan-card-ref-btn"
          onClick={() => onSelectItem?.(item)}
        >
          {item.ref}
        </button>
        {showGithubIssue ? (
          <span className="plan-card-gh-ref" data-plan-card-gh={item.githubIssue}>
            {item.githubIssue}
          </span>
        ) : null}
        <span className={`plan-prio plan-prio--${item.priority}`}>
          {item.priority.toUpperCase()}
        </span>
        {updatedRelative ? (
          <time
            className="plan-card-updated"
            title={
              updatedAbsolute
                ? t('pm.board.updatedAt', { time: updatedAbsolute })
                : undefined
            }
            data-plan-card-updated={item.ref}
          >
            <Clock size={10} aria-hidden="true" />
            <span>{updatedRelative}</span>
          </time>
        ) : null}
      </div>

      <button
        type="button"
        className="plan-card-title"
        onClick={() => onSelectItem?.(item)}
      >
        {item.title}
      </button>

      {phaseLabel || visibleLabels.length > 0 ? (
        <div className="plan-card-labels">
          {phaseLabel ? <span className="plan-tag plan-tag--phase">{phaseLabel}</span> : null}
          {visibleLabels.map((label) => (
            <span className="plan-tag plan-tag--label" key={label}>
              {label}
            </span>
          ))}
          {hiddenLabelCount > 0 ? (
            <span className="plan-tag plan-tag--more">
              {t('pm.board.moreLabels', { count: hiddenLabelCount })}
            </span>
          ) : null}
        </div>
      ) : null}

      {latestRun || linkSignal.prNumber || linkSignal.branch || item.ownerFiles.length > 0 || item.dod.length > 0 || (item.bindings && item.bindings.length > 0) ? (
        <div className="plan-card-meta">
          {latestRun ? (
            <span
              className={`plan-run-pill plan-run-pill--${runStateTone(latestRun.state)}`}
              data-plan-card-run={latestRun.state}
            >
              <Activity size={10} aria-hidden="true" />
              <span>{t(`pm.run.${latestRun.state}`)}</span>
            </span>
          ) : null}
          {linkSignal.prNumber ? (
            <span className="plan-pr-pill" data-plan-card-pr={linkSignal.prNumber}>
              <GitPullRequest size={10} aria-hidden="true" />
              <span>{t('pm.board.prBadge', { number: linkSignal.prNumber })}</span>
            </span>
          ) : linkSignal.branch ? (
            <span className="plan-meta-chip plan-meta-chip--bound" title={linkSignal.branch}>
              <GitBranch size={10} aria-hidden="true" />
              <span className="plan-meta-chip__truncate">{linkSignal.branch}</span>
            </span>
          ) : item.bindings && item.bindings.length > 0 ? (
            <span className="plan-meta-chip plan-meta-chip--bound">
              <GitBranch size={10} aria-hidden="true" />
              <span>{t('pm.board.bindingsCount', { count: item.bindings.length })}</span>
            </span>
          ) : null}
          {item.ownerFiles.length > 0 ? (
            <span className="plan-meta-chip" title={item.ownerFiles.join(', ')}>
              <FileCode2 size={10} aria-hidden="true" />
              <span>{t('pm.board.ownerFilesCount', { count: item.ownerFiles.length })}</span>
            </span>
          ) : null}
          {item.dod.length > 0 ? (
            <span className="plan-meta-chip">
              {t('pm.board.dodCount', { done: dodDone, total: item.dod.length })}
            </span>
          ) : null}
        </div>
      ) : null}

      {item.dod.length > 0 ? (
        <div className="plan-card-dod">
          {item.dod.slice(0, 3).map((check, idx) => (
            <button
              key={`${item.ref}-dod-${idx}`}
              type="button"
              className="plan-dod-line"
              onClick={() => void onToggleDod(item.ref, idx, !check.checked)}
            >
              {check.checked ? (
                <CheckSquare size={12} aria-hidden="true" />
              ) : (
                <Square size={12} aria-hidden="true" />
              )}
              <span className={check.checked ? 'plan-dod-done' : ''}>{check.text}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="plan-card-foot">
        <select
          className="plan-card-status-select"
          aria-label={t('pm.board.statusAria', { ref: item.ref })}
          value={item.status}
          onChange={(event) =>
            void onUpdateStatus(item.ref, event.target.value as WorkItemStatus)
          }
        >
          {TASK_STATUSES.map((status) => (
            <option key={status} value={status}>
              {t(`pm.board.col.${status}`)}
            </option>
          ))}
        </select>

        {nextStatus ? (
          <button
            type="button"
            className="plan-card-quick-next"
            data-plan-quick-next={item.ref}
            title={t('pm.board.quickNext', { status: t(`pm.board.col.${nextStatus}`) })}
            aria-label={t('pm.board.quickNext', { status: t(`pm.board.col.${nextStatus}`) })}
            onClick={() => void onUpdateStatus(item.ref, nextStatus)}
          >
            <ArrowRight size={11} aria-hidden="true" />
            <span>{t(`pm.board.col.${nextStatus}`)}</span>
          </button>
        ) : null}

        {onStartWorkItem ? (
          <button
            type="button"
            className="plan-card-start-btn"
            data-plan-start-work={item.ref}
            onClick={() => onStartWorkItem(item)}
          >
            <Play size={11} aria-hidden="true" />
            <span>{t('pm.board.startWork')}</span>
          </button>
        ) : null}
      </div>
    </article>
  );
}
