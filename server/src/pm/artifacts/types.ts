/** Artifact tuple: [projectId, "artifact", "artifact", artifactId]. */
export interface ArtifactIdentity {
  projectId: string;
  artifactId: string;
  canonicalRef: string;
}

export type ArtifactKind = "file" | "diff" | "report" | "media" | "external";

export interface ArtifactVersion extends ArtifactIdentity {
  /** Version tuple: [projectId, "artifact-version", artifactId, versionId]. */
  versionId: string;
  versionRef: string;
  kind: ArtifactKind;
  title: string;
  createdAt: number;
  /** Immutable provenance snapshots; missing locators do not remove history. */
  workItemRef: string | null;
  runId: string | null;
  session: { hostId: string; provider: string; sessionId: string } | null;
  source: { workspaceId: string; relativePath: string; sourceIdentity: string } | { externalUrl: string };
  digest: string | null;
  bytes: number | null;
  mediaType: string | null;
}

export interface ArtifactEvidence {
  artifactRef: string;
  versionRef: string;
  digest: string | null;
  /** Stable DoD identity is optional; positional checkbox indexes are not identities. */
  criterionRef: string | null;
}

interface AcceptanceEventBase {
  schemaVersion: 1;
  eventId: string;
  operationId: string;
  projectId: string;
  /** Canonical four-part reference, never a bare filename, title or task ID. */
  targetRef: string;
  artifactRef: string;
  versionRef: string;
  /** Authenticated human principal and server clock; not caller-controlled facts. */
  actor: { kind: "human"; userId: string };
  at: number;
  evidence: ArtifactEvidence[];
  note: string | null;
}

export interface ArtifactAcceptEvent extends AcceptanceEventBase {
  action: "accept";
  targetAcceptEventId: null;
}

export interface ArtifactRevokeEvent extends AcceptanceEventBase {
  action: "revoke";
  /** Must identify an earlier accept for the same project, target and version. */
  targetAcceptEventId: string;
}

/** Append-only events; execution, task status and checkboxes never create these. */
export type ArtifactAcceptanceEvent = ArtifactAcceptEvent | ArtifactRevokeEvent;

export interface ArtifactAcceptanceInput {
  operationId: string;
  targetRef: string;
  artifactRef: string;
  versionRef: string;
  action: "accept" | "revoke";
  targetAcceptEventId?: string | null;
  evidence: ArtifactEvidence[];
  note?: string | null;
}

export interface ArtifactVersionView extends ArtifactVersion {
  availability: "available" | "missing" | "unverified" | "stale";
  preview: "text" | "image" | "metadata";
  accepted: boolean;
  acceptanceEvents: ArtifactAcceptanceEvent[];
}
