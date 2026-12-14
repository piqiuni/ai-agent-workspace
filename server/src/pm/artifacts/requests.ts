import type { ArtifactAcceptanceInput } from "./types.js";

export function normalizeRegistration(input: {
  operationId: string; artifactId?: string; title: string; kind: string;
  source: { externalUrl: string } | { workspaceId: string; relativePath: string };
  workItemRef?: string; runId?: string;
}) {
  return { operationId: input.operationId, artifactId: input.artifactId ?? null,
    title: input.title.trim(), kind: input.kind,
    source: "externalUrl" in input.source ? { externalUrl: input.source.externalUrl }
      : { workspaceId: input.source.workspaceId, relativePath: input.source.relativePath },
    workItemRef: input.workItemRef ?? null, runId: input.runId ?? null };
}

export function normalizeAcceptance(input: ArtifactAcceptanceInput) {
  return { operationId: input.operationId, targetRef: input.targetRef,
    artifactRef: input.artifactRef, versionRef: input.versionRef, action: input.action,
    targetAcceptEventId: input.targetAcceptEventId ?? null,
    evidence: input.evidence.map(({ artifactRef, versionRef, digest, criterionRef }) =>
      ({ artifactRef, versionRef, digest, criterionRef })), note: input.note ?? null };
}
