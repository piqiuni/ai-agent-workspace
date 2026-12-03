import { request } from './api/core';
import type { SessionRelationsResponse } from './sessionRelationsContract';

/** Loaded only when the lazy relation inspector is expanded. */
export async function fetchSessionRelations(
  identityKey: string,
): Promise<SessionRelationsResponse> {
  const query = new URLSearchParams({ identityKey });
  return request<SessionRelationsResponse>(
    `/sessions/relations?${query.toString()}`,
  );
}
