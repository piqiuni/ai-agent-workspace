import type { TaskRow } from '../model';
import { canonicalItemRef, parseItemRef } from '../../workItemEdit';

export interface DependencyState {
  row: TaskRow;
  dependencies: string[];
  unknown: string[];
  cycle: boolean;
  blocked: boolean;
  level: number;
}
/** Iterative DFS and reverse propagation remain O(nodes + edges), including very long chains. */
export function dependencyStates(rows: readonly TaskRow[]): Map<string, DependencyState> {
  const states = new Map<string, DependencyState>();
  const reverse = new Map<string, string[]>();
  for (const row of rows) states.set(row.key, {
    row, dependencies: [], unknown: [], cycle: false, blocked: row.item.status === 'blocked', level: 0,
  });
  for (const state of states.values()) for (const raw of new Set(state.row.item.dependsOn)) {
    const parsed = parseItemRef(raw);
    const key = raw.startsWith('sovrel-ref:')
      ? parsed ? canonicalItemRef(parsed.projectId, parsed.ref, parsed.tracker) : null
      : canonicalItemRef(state.row.projectId, raw, state.row.tracker);
    if (!key || !states.has(key)) { state.unknown.push(raw); continue; }
    state.dependencies.push(key);
    const parents = reverse.get(key) ?? []; parents.push(state.row.key); reverse.set(key, parents);
  }
  const visited = new Set<string>(), order: string[] = [];
  for (const root of states.keys()) {
    if (visited.has(root)) continue;
    const stack = [{ key: root, edge: 0 }];
    visited.add(root);
    while (stack.length) {
      const frame = stack[stack.length - 1]!, state = states.get(frame.key)!;
      const child = state.dependencies[frame.edge++];
      if (child === undefined) {
        order.push(frame.key); stack.pop(); continue;
      }
      if (!visited.has(child)) {
        visited.add(child);
        stack.push({ key: child, edge: 0 });
      }
    }
  }
  visited.clear();
  for (const root of order.reverse()) {
    if (visited.has(root)) continue;
    const component: string[] = [], stack = [root];
    visited.add(root);
    while (stack.length) {
      const key = stack.pop()!; component.push(key);
      for (const parent of reverse.get(key) ?? []) if (!visited.has(parent)) {
        visited.add(parent); stack.push(parent);
      }
    }
    if (component.length > 1 || states.get(root)!.dependencies.includes(root))
      for (const key of component) states.get(key)!.cycle = true;
  }
  const blocked = [...states.values()].filter(state => state.blocked || state.cycle || state.unknown.length);
  const queue = blocked.map(state => state.row.key), seen = new Set(queue);
  for (let i = 0; i < queue.length; i++) {
    const key = queue[i]!, source = states.get(key)!;
    if (source.row.item.status === 'done' || source.row.item.status === 'cancelled') { source.blocked = false; continue; }
    source.blocked = true;
    for (const parent of reverse.get(key) ?? []) if (!seen.has(parent)) { seen.add(parent); queue.push(parent); }
  }
  const remaining = new Map([...states].map(([key, state]) => [key, state.dependencies.length]));
  const ready = [...states.keys()].filter(key => remaining.get(key) === 0);
  for (let i = 0; i < ready.length; i++) {
    const key = ready[i]!;
    for (const parent of reverse.get(key) ?? []) {
      const state = states.get(parent)!;
      state.level = Math.min(8, Math.max(state.level, states.get(key)!.level + 1));
      remaining.set(parent, remaining.get(parent)! - 1);
      if (remaining.get(parent) === 0) ready.push(parent);
    }
  }
  return states;
}
