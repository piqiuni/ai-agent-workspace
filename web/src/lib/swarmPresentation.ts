import type { AgySwarmBoardMessage, AgySwarmMember, AgySwarmMemberState } from './api';
import type { SwarmLifecycle } from './agySwarmModel';

export type SwarmDisplayState = AgySwarmMemberState | 'done' | 'blocked';

/** A board post describes a task, not the process. Never turn a kill into a success. */
export function swarmMemberState(
  member: AgySwarmMember,
  lifecycle: SwarmLifecycle,
  latest?: AgySwarmBoardMessage,
): SwarmDisplayState {
  if (member.state === 'killed') return 'killed';
  const report = latest?.kind === 'message' ? latest.text : '';
  if (member.state === 'stopped') {
    return member.role === 'worker' && /\[done\]/i.test(report) && !/\[stall\]/i.test(report) ? 'done' : 'stopped';
  }
  if (member.state === 'unknown' || lifecycle === 'unknown') return 'unknown';
  if (lifecycle === 'ended') return 'stopped';
  if (member.state === 'waiting' && /\[stall\]/i.test(report)) return 'blocked';
  return member.state;
}

export function countSwarmMembers(
  members: readonly AgySwarmMember[],
  messages: readonly AgySwarmBoardMessage[],
  lifecycle: SwarmLifecycle,
) {
  const last = new Map(messages.map(message => [message.agent.toLowerCase(), message]));
  const totals: Record<SwarmDisplayState, number> = {
    working: 0, waiting: 0, stopped: 0, done: 0, blocked: 0, killed: 0, unknown: 0,
  };
  for (const member of members) {
    totals[swarmMemberState(member, lifecycle, last.get(member.name.toLowerCase()))]++;
  }
  return totals;
}
