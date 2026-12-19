import {
  projectRunsDelegation,
  projectRunsSwarm,
  projectRunsTask,
  sortRunsDelegations,
  sortRunsSwarms,
  sortRunsTasks,
} from './projection';
import type {
  ParsedRunsGatewayEvent,
  RunsProjection,
} from './types';

function upsertById<T extends { readonly id: string }>(
  items: readonly T[],
  incoming: T,
): T[] {
  const index = items.findIndex((item) => item.id === incoming.id);
  if (index < 0) return [...items, incoming];
  return items.map((item, itemIndex) => (itemIndex === index ? incoming : item));
}

export function applyRunsGatewayEvent(
  projection: RunsProjection,
  event: ParsedRunsGatewayEvent,
): RunsProjection | null {
  if (event.type === 'runs.task.upsert') {
    if (projection.capabilities.tasks !== 'supported') return null;
    const task = projectRunsTask(event.task, projection.capabilities);
    return Object.freeze({
      ...projection,
      epoch: event.epoch,
      sequence: event.sequence,
      tasks: sortRunsTasks(upsertById(projection.tasks, task)),
    });
  }
  if (event.type === 'runs.delegation.upsert') {
    if (projection.capabilities.delegations !== 'supported') return null;
    const delegation = projectRunsDelegation(event.delegation);
    return Object.freeze({
      ...projection,
      epoch: event.epoch,
      sequence: event.sequence,
      delegations: sortRunsDelegations(
        upsertById(projection.delegations, delegation),
      ),
    });
  }
  if (projection.capabilities.swarms !== 'supported') return null;
  const swarm = projectRunsSwarm(event.swarm);
  const index = projection.swarms.findIndex(
    (entry) => entry.conversationId === swarm.conversationId,
  );
  const swarms =
    index < 0
      ? [...projection.swarms, swarm]
      : projection.swarms.map((entry, entryIndex) =>
          entryIndex === index ? swarm : entry,
        );
  return Object.freeze({
    ...projection,
    epoch: event.epoch,
    sequence: event.sequence,
    swarms: sortRunsSwarms(swarms),
  });
}
