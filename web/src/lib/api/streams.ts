export function streamPath(hostId: string, sessionId: string): string {
  return `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/stream`;
}

export function agyStreamPath(hostId: string, conversationId: string): string {
  return `/hosts/${encodeURIComponent(hostId)}/agy/conversations/${encodeURIComponent(conversationId)}/stream`;
}
