import type {
  PhaseSummary,
  ProjectPmConfig,
  WorkItem,
  WorkItemPriority,
  WorkItemStatus,
} from '../../lib/api';
import type { PmRunState, PmRunView } from '../../lib/api/types/pmRuns';
import type { PlanningSummary } from '../../lib/api/types/pmMilestones';

export interface PlanProgressStats {
  total: number;
  activeTotal: number;
  done: number;
  inProgress: number;
  review: number;
  blocked: number;
  ready: number;
  backlog: number;
  cancelled: number;
  remaining: number;
  completionRate: number;
  inProgressPct: number;
  blockedPct: number;
  githubLinkedCount: number;
  activeRunCount: number;
}

export interface PlanQuickFilterState {
  status: '' | WorkItemStatus;
  priority: '' | WorkItemPriority;
  phase: string;
  search?: string;
}

export interface MilestoneProgressMetrics {
  total: number;
  activeTotal: number;
  done: number;
  remaining: number;
  blocked: number;
  cancelled: number;
  completionRate: number;
  isComplete: boolean;
  hasBlocked: boolean;
}

export interface ItemLinkSignal {
  prNumber: string | null;
  branch: string | null;
}

const ACTIVE_RUN_STATES = new Set<PmRunState>(['running', 'queued', 'waiting_approval']);

export function computePlanProgressStats(
  items: readonly WorkItem[],
  runs: readonly PmRunView[] = [],
  config?: ProjectPmConfig | null,
): PlanProgressStats {
  let done = 0;
  let inProgress = 0;
  let review = 0;
  let blocked = 0;
  let ready = 0;
  let backlog = 0;
  let cancelled = 0;
  let githubLinkedCount = 0;

  for (const item of items) {
    if (item.githubIssue || config?.mode === 'github') {
      githubLinkedCount += 1;
    }
    switch (item.status) {
      case 'done':
        done += 1;
        break;
      case 'in_progress':
        inProgress += 1;
        break;
      case 'review':
        review += 1;
        break;
      case 'blocked':
        blocked += 1;
        break;
      case 'ready':
        ready += 1;
        break;
      case 'cancelled':
        cancelled += 1;
        break;
      default:
        backlog += 1;
        break;
    }
  }

  const total = items.length;
  const activeTotal = Math.max(0, total - cancelled);
  const remaining = Math.max(0, activeTotal - done);
  const completionRate = activeTotal > 0 ? Math.round((done / activeTotal) * 100) : 0;
  const inProgressPct = activeTotal > 0 ? Math.round(((inProgress + review) / activeTotal) * 100) : 0;
  const blockedPct = activeTotal > 0 ? Math.round((blocked / activeTotal) * 100) : 0;
  const activeRunCount = runs.filter((run) => ACTIVE_RUN_STATES.has(run.state)).length;

  return {
    total,
    activeTotal,
    done,
    inProgress,
    review,
    blocked,
    ready,
    backlog,
    cancelled,
    remaining,
    completionRate,
    inProgressPct,
    blockedPct,
    githubLinkedCount,
    activeRunCount,
  };
}

export function extractMilestoneOptions(
  items: readonly WorkItem[],
  phases: readonly PhaseSummary[] = [],
): string[] {
  const options = new Set<string>();
  for (const phase of phases) {
    if (phase.id && phase.id !== 'unscheduled') {
      options.add(phase.id);
    }
  }
  for (const item of items) {
    if (item.phase) options.add(item.phase);
    if (item.milestoneRef) options.add(item.milestoneRef);
  }
  return [...options];
}

export function filterPlanItems(
  items: readonly WorkItem[],
  filter: PlanQuickFilterState,
): WorkItem[] {
  const q = (filter.search ?? '').trim().toLowerCase();
  return items.filter((item) => {
    if (filter.status && item.status !== filter.status) return false;
    if (filter.priority && item.priority !== filter.priority) return false;
    if (filter.phase && item.phase !== filter.phase && item.milestoneRef !== filter.phase) {
      return false;
    }
    if (q) {
      const hit =
        item.ref.toLowerCase().includes(q) ||
        item.title.toLowerCase().includes(q) ||
        (item.githubIssue?.toLowerCase().includes(q) ?? false) ||
        (item.labels?.some((label) => label.toLowerCase().includes(q)) ?? false) ||
        item.ownerFiles.some((file) => file.toLowerCase().includes(q));
      if (!hit) return false;
    }
    return true;
  });
}

export function latestRunByItemRef(runs: readonly PmRunView[]): Map<string, PmRunView> {
  const map = new Map<string, PmRunView>();
  for (const run of runs) {
    const ref = run.nativeRef;
    if (!ref) continue;
    const prev = map.get(ref);
    const currentTs = run.endedAt ?? run.startedAt ?? run.createdAt;
    const prevTs = prev ? (prev.endedAt ?? prev.startedAt ?? prev.createdAt) : -1;
    if (!prev || currentTs >= prevTs) {
      map.set(ref, run);
    }
  }
  return map;
}

const PR_URL_REGEX = /\/pull\/(\d+)\b/i;

export function extractItemLinkSignal(item: WorkItem, run?: PmRunView | null): ItemLinkSignal {
  const urlMatch = item.externalUrl ? PR_URL_REGEX.exec(item.externalUrl) : null;
  const prNumber = urlMatch?.[1] ?? null;
  const branch =
    run?.branch ??
    item.bindings?.find((binding) => Boolean(binding.branch))?.branch ??
    null;
  return { prNumber, branch };
}

export function getQuickNextStatus(status: WorkItemStatus): WorkItemStatus | null {
  switch (status) {
    case 'inbox':
    case 'backlog':
      return 'ready';
    case 'ready':
      return 'in_progress';
    case 'in_progress':
      return 'review';
    case 'review':
      return 'done';
    case 'blocked':
      return 'in_progress';
    case 'done':
    case 'cancelled':
      return null;
  }
}

export function runStateTone(state: PmRunState): 'accent' | 'ok' | 'warn' | 'danger' | 'neutral' {
  switch (state) {
    case 'running':
    case 'queued':
      return 'accent';
    case 'completed':
      return 'ok';
    case 'waiting_approval':
    case 'disconnected':
    case 'outcome_unknown':
      return 'warn';
    case 'blocked':
    case 'failed':
      return 'danger';
  }
}

export function computeMilestoneProgress(node: PlanningSummary): MilestoneProgressMetrics {
  const total = Math.max(node.total, node.items.length);
  const cancelled = Math.max(0, node.cancelled);
  const activeTotal = Math.max(0, total - cancelled);
  const done = Math.min(activeTotal, Math.max(0, node.done));
  const remaining = Math.max(0, activeTotal - done);
  const blocked = Math.max(0, node.blocked);
  const completionRate =
    activeTotal > 0
      ? Math.round((done / activeTotal) * 100)
      : node.state === 'complete'
        ? 100
        : 0;
  return {
    total,
    activeTotal,
    done,
    remaining,
    blocked,
    cancelled,
    completionRate,
    isComplete: node.state === 'complete' || (activeTotal > 0 && remaining === 0),
    hasBlocked: blocked > 0 || node.state === 'blocked',
  };
}
