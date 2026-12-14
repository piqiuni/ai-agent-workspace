import { normalizeAcceptance, normalizeRegistration } from '../../../../server/src/pm/artifacts/requests';
import type { ArtifactAcceptanceInput } from '../../../../server/src/pm/artifacts/types';
import { artifactsApi } from '../../lib/api/pmArtifacts';

export type Registration = Parameters<typeof artifactsApi.register>[1];
export type ArtifactIntent = { kind: 'register'; request: Registration } |
  { kind: 'acceptance'; request: ArtifactAcceptanceInput };
export const intentKey = (userId: string, projectId: string) =>
  `sovrel:artifact-intent:v1:${JSON.stringify([userId, projectId])}`;
export function readIntent(key: string): ArtifactIntent | null {
  const raw = localStorage.getItem(key);
  if (!raw) return null;
  const value = JSON.parse(raw) as ArtifactIntent;
  if (!value || !['register', 'acceptance'].includes(value.kind) ||
    typeof value.request?.operationId !== 'string') throw new Error('invalid_artifact_intent');
  return value;
}
export async function intentDigest(intent: ArtifactIntent): Promise<string> {
  const normalized = intent.kind === 'register' ? normalizeRegistration(intent.request) : normalizeAcceptance(intent.request);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(normalized)));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}
export async function reconcileIntent(projectId: string, key: string): Promise<boolean> {
  const intent = readIntent(key);
  if (!intent) return true;
  const { operation } = await artifactsApi.receipt(projectId, intent.kind, intent.request.operationId);
  if (!operation || operation.kind !== intent.kind || operation.requestDigest !== await intentDigest(intent)) return false;
  // Never erase a newer operation written by another mounted surface.
  if (localStorage.getItem(key) === JSON.stringify(intent)) localStorage.removeItem(key);
  return !readIntent(key);
}
