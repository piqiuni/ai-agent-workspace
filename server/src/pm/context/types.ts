export type ContextSourceKind = "document" | "task" | "artifact" | "conversation" | "memory";
export type ContextMemoryScope = "personal" | "project" | "task" | "experience";

export interface ContextSource {
  ref: string;
  projectId: string;
  kind: ContextSourceKind;
  scope: ContextMemoryScope;
  title: string;
  digest: string;
  href: string;
  text: string;
  clipped?: boolean;
}

export interface ContextCandidate extends Omit<ContextSource, "text"> {
  excerpt: string;
  disabled: boolean;
  correction: string | null;
  revision: number;
}

export interface ContextOverlay {
  sourceRef: string;
  sourceDigest: string;
  disabled: boolean;
  correction: string | null;
  scope: ContextMemoryScope;
  revision: number;
}

export interface ContextSelection {
  id: string;
  projectId: string;
  createdAt: number;
  expiresAt: number;
  budget: number;
  text: string;
  truncated: boolean;
  sources: Array<{ ref: string; digest: string; overlayRevision: number }>;
}

export class ContextError extends Error {
  constructor(message: string, readonly status = 409, readonly code = "context_invalidated") {
    super(message);
    this.name = "ContextError";
  }
}
