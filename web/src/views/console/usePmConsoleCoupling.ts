import type {
  LogicalProject,
  OwnerFileConflict,
  WorkItem,
  Workspace,
} from '../../lib/api';

export const SOVREL_PM_OPEN_INTAKE_EVENT = 'sovrel:pm-open-intake';
export const SOVREL_PM_OPEN_START_WORK_EVENT = 'sovrel:pm-open-start-work';
export const SOVREL_PM_OPEN_DETAIL_EVENT = 'sovrel:pm-open-detail';
export const SOVREL_PM_OPEN_PROMOTE_EVENT = 'sovrel:pm-open-promote';
export const SOVREL_PM_CHANGED_EVENT = 'sovrel:pm-changed';

export interface PmOpenIntakeDetail {
  projectId: string;
  initialNotes?: string;
  initialDraftText?: string;
  phases?: readonly string[];
}

export interface PmOpenStartWorkDetail {
  tracker?: string;
  projectId: string;
  item: WorkItem;
  conflicts?: readonly OwnerFileConflict[];
}

export interface PmOpenDetailDetail {
  projectId?: string;
  projectCwd?: string;
  hostId?: string;
  workItemRef: string;
  initialItem?: WorkItem | null;
}

export interface PmChangedDetail {
  projectId: string;
}

export interface PmOpenPromoteDetail {
  projectId: string;
  githubRepo?: string | null;
  githubProjectNumber?: number | null;
  phases?: readonly string[];
  initialTab?: 'promote' | 'snapshot';
}

const MD_REF_TAG_RE = /^MD-\d+$/i;
const GH_REF_TAG_RE = /^#\d+$/;

export function extractWorkItemRefFromTags(tags: readonly string[]): string | null {
  const normalized = tags.map((tag) => tag.trim()).filter(Boolean);
  const hasPmMarker = normalized.some((tag) => tag.toLowerCase() === 'pm');
  for (const tag of normalized) {
    if (MD_REF_TAG_RE.test(tag)) return tag.toUpperCase();
    if (hasPmMarker && GH_REF_TAG_RE.test(tag)) return tag;
  }
  return null;
}

function normalizeCwd(value: string | null | undefined): string {
  return String(value ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function resolveProjectForWorkspace(
  logicalProjects: readonly LogicalProject[],
  workspaces: readonly Workspace[],
  target: { projectId?: string; projectCwd?: string; hostId?: string },
): LogicalProject | null {
  if (target.projectId) {
    const direct = logicalProjects.find((project) => project.id === target.projectId);
    if (direct) return direct;
  }
  const cwdKey = normalizeCwd(target.projectCwd);
  if (cwdKey) {
    for (const project of logicalProjects) {
      if (
        project.workspaces.some(
          (ws) =>
            normalizeCwd(ws.cwd) === cwdKey &&
            (!target.hostId || ws.hostId === target.hostId),
        )
      ) {
        return project;
      }
    }
    const wsMatch = workspaces.find(
      (ws) =>
        normalizeCwd(ws.cwd) === cwdKey &&
        (!target.hostId || ws.hostId === target.hostId) &&
        Boolean(ws.projectId),
    );
    if (wsMatch?.projectId) {
      const byWs = logicalProjects.find((project) => project.id === wsMatch.projectId);
      if (byWs) return byWs;
    }
  }
  return null;
}

function emitWindowEvent<T>(name: string, detail: T): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new CustomEvent<T>(name, { detail }));
}

export function dispatchPmOpenIntake(detail: PmOpenIntakeDetail): void {
  emitWindowEvent(SOVREL_PM_OPEN_INTAKE_EVENT, detail);
}

export function dispatchPmOpenStartWork(detail: PmOpenStartWorkDetail): void {
  emitWindowEvent(SOVREL_PM_OPEN_START_WORK_EVENT, detail);
}

export function dispatchPmOpenDetail(detail: PmOpenDetailDetail): void {
  emitWindowEvent(SOVREL_PM_OPEN_DETAIL_EVENT, detail);
}

export function dispatchPmOpenPromote(detail: PmOpenPromoteDetail): void {
  emitWindowEvent(SOVREL_PM_OPEN_PROMOTE_EVENT, detail);
}

export function dispatchPmChanged(detail: PmChangedDetail): void {
  emitWindowEvent(SOVREL_PM_CHANGED_EVENT, detail);
}
