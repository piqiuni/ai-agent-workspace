import type { SessionLiveOwner } from "../contracts.js";

export type SessionExternalActivitySource =
  | "codex-writer-lock"
  | "paseo-metadata"
  | "agy-transcript"
  | "send-conflict";

export interface SessionExternalActivityEvidence {
  source: SessionExternalActivitySource;
  observedAt: number;
  expiresAt: number;
}

type OwnershipSessionShape = {
  status: string;
  liveOwner?: SessionLiveOwner;
  externalBusy?: boolean;
  externalActivity?: SessionExternalActivityEvidence | null;
};

const MAX_EVIDENCE_LIFETIME_MS = 10 * 60_000;
const MAX_CLOCK_SKEW_MS = 60_000;

function validEvidence(
  evidence: SessionExternalActivityEvidence | null | undefined,
  now: number,
): boolean {
  if (!evidence) return false;
  const { observedAt, expiresAt } = evidence;
  if (!Number.isFinite(observedAt) || !Number.isFinite(expiresAt)) return false;
  if (observedAt <= 0 || expiresAt <= observedAt) return false;
  if (observedAt > now + MAX_CLOCK_SKEW_MS || expiresAt <= now) return false;
  return expiresAt - observedAt <= MAX_EVIDENCE_LIFETIME_MS;
}

export function clearExternalActivity<T extends OwnershipSessionShape>(session: T): T {
  return {
    ...session,
    externalBusy: false,
    liveOwner: null,
    externalActivity: null,
  };
}

/**
 * Attaches bounded evidence supplied by an actual external activity source.
 * Evidence expires independently of cached session metadata, so a client cannot
 * keep a ghost owner alive by reopening the same transcript.
 */
export function withExternalActivity<T extends OwnershipSessionShape>(
  session: T,
  evidence: SessionExternalActivityEvidence,
  now = Date.now(),
): T {
  if (session.status === "idle" || session.status === "error") {
    return clearExternalActivity(session);
  }
  if (!validEvidence(evidence, now)) return clearExternalActivity(session);
  return {
    ...session,
    status: "running",
    liveOwner: "external",
    externalBusy: true,
    externalActivity: evidence,
  };
}

/**
 * Reconciles ownership fields before they leave the server. Canonical idle/error
 * always wins over stale evidence, and evidence must remain live to preserve an
 * external owner.
 */
export function normalizeExternalActivity<T extends OwnershipSessionShape>(
  session: T,
  now = Date.now(),
): T {
  if (session.status === "idle" || session.status === "error") {
    return clearExternalActivity(session);
  }

  const evidence = session.externalActivity;
  if (validEvidence(evidence, now)) {
    return {
      ...session,
      liveOwner: "external",
      externalBusy: true,
    };
  }

  if (session.externalBusy === true || session.liveOwner === "external") {
    return {
      ...clearExternalActivity(session),
      status:
        session.status === "running" && session.liveOwner === "external"
          ? "idle"
          : session.status,
    };
  }

  return session;
}
