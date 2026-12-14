import { clampSplitRatio } from '../../console/useConsoleSplitPane';

export type LayoutRef =
  | { kind: 'task'; ref: string; tracker: string }
  | { kind: 'doc'; path: string }
  | { kind: 'session'; runId: string }
  | { kind: 'diff'; workspaceId: string };
export interface ProjectLayout {
  version: 1;
  primary: LayoutRef | null;
  secondary: LayoutRef | null;
  ratio: number;
  focus: 'primary' | 'secondary';
}
export function layoutKey(userId: string, projectId: string): string {
  return `sovrel.project-layout.v1:${JSON.stringify([userId, projectId])}`;
}
export function emptyLayout(): ProjectLayout {
  return { version: 1, primary: null, secondary: null, ratio: 0.5, focus: 'primary' };
}
function locator(value: unknown): LayoutRef | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const text = (key: string) => typeof row[key] === 'string' && row[key].length > 0 && row[key].length < 2048;
  if (row.kind === 'task' && text('ref') && text('tracker')) return { kind: 'task', ref: row.ref as string, tracker: row.tracker as string };
  if (row.kind === 'doc' && text('path')) return { kind: 'doc', path: row.path as string };
  if (row.kind === 'session' && text('runId')) return { kind: 'session', runId: row.runId as string };
  if (row.kind === 'diff' && text('workspaceId')) return { kind: 'diff', workspaceId: row.workspaceId as string };
  return null;
}
export function parseLayout(raw: string | null): ProjectLayout {
  try {
    const value = JSON.parse(raw ?? 'null');
    if (value?.version !== 1) return emptyLayout();
    return { version: 1, primary: locator(value.primary), secondary: locator(value.secondary),
      ratio: clampSplitRatio(value.ratio), focus: value.focus === 'secondary' ? 'secondary' : 'primary' };
  } catch { return emptyLayout(); }
}
export function serializeLayout(value: ProjectLayout): string {
  return JSON.stringify(parseLayout(JSON.stringify(value)));
}
