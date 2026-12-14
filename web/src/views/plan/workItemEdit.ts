import type { WorkItem, WorkItemPatch } from '../../lib/api';

export interface WorkItemDraft {
  title: string; body: string; dod: string; dependsOn: string; startDate: string; dueDate: string;
}
export function itemDraft(item: WorkItem): WorkItemDraft {
  return { title: item.title, body: item.body, dod: item.dod.map(check =>
    `[${check.checked ? 'x' : ' '}] ${check.text}`).join('\n'), dependsOn: item.dependsOn.join('\n'),
    startDate: item.startDate ?? '', dueDate: item.dueDate ?? '' };
}
export function draftPatch(draft: WorkItemDraft, base: WorkItem): WorkItemPatch {
  return { title: draft.title, body: draft.body,
    dod: draft.dod.split('\n').filter(line => line.trim()).map(line => ({
      checked: /^\s*\[x\]/i.test(line), text: line.replace(/^\s*\[[ x]\]\s*/i, ''),
    })), dependsOn: draft.dependsOn.split('\n').map(ref => ref.trim()).filter(Boolean),
    startDate: draft.startDate || null, dueDate: draft.dueDate || null,
    expectedDigest: base.contentDigest, expectedUpdatedAt: base.updatedAt };
}
export function canonicalItemRef(projectId: string, ref: string, tracker: string): string {
  return `sovrel-ref:v1:${JSON.stringify([projectId, 'work-item', tracker, ref])}`;
}
export function parseItemRef(value: string): { projectId: string; tracker: string; ref: string } | null {
  if (!value.startsWith('sovrel-ref:v1:')) return null;
  try {
    const tuple: unknown = JSON.parse(value.slice('sovrel-ref:v1:'.length));
    if (!Array.isArray(tuple) || tuple.length !== 4 || tuple[1] !== 'work-item' ||
        tuple.some(part => typeof part !== 'string' || !part) ||
        !(tuple[2] === 'markdown' || /^github:[^/]+\/[^/]+$/.test(tuple[2]))) return null;
    return { projectId: tuple[0], tracker: tuple[2], ref: tuple[3] };
  } catch { return null; }
}
