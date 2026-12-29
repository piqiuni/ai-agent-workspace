import type { HostRow } from "../../db.js";
import { cachedSession, cachedSummary } from "../../sessions.js";
import { inspectLocalAgyBusyState } from "../../sessions/localAgySessions.js";
import { readRemoteAgySessionTranscript } from "../../sessions/remoteAgySessions.js";
import {
  acpSessionFor,
  hostSupportsAcp,
  loadAcpSession,
} from "../acp.js";
import type { AcpSessionState } from "../acp/sessionStore.js";

export interface EnsureAcpSessionOptions {
  userId: string;
  host: HostRow;
  cid: string;
  bodyCwd?: string | null;
  requireImageInput?: boolean;
  launchOverride?: { command: string; args: string[] };
}

/**
 * Transparently hydrates an idle-released or historical local/SSH AGY session
 * via ACP `session/load` / `session/resume` when sending images or talking to
 * an unloaded SSH AGY session. Returns `null` when no safe workspace cwd exists
 * (e.g. a nonexistent local UUID with no caller-supplied cwd).
 */
export async function ensureAcpSessionForMessage(
  options: EnsureAcpSessionOptions,
): Promise<AcpSessionState | null> {
  const bareCid = options.cid.trim().replace(/^agy:/, "");
  if (!bareCid) return null;
  const existing = acpSessionFor(options.userId, options.host.id, bareCid);
  if (existing) return existing;
  if (!hostSupportsAcp(options.host)) return null;

  const canonicalId = `agy:${bareCid}`;
  let resolvedCwd =
    options.bodyCwd?.trim() ||
    cachedSession(options.host.id, canonicalId)?.session.cwd?.trim() ||
    cachedSession(options.host.id, bareCid)?.session.cwd?.trim() ||
    cachedSummary(options.host.id, canonicalId)?.cwd?.trim() ||
    cachedSummary(options.host.id, bareCid)?.cwd?.trim() ||
    null;

  if (!resolvedCwd && options.host.config.kind === "local") {
    try {
      const inspection = inspectLocalAgyBusyState(bareCid);
      resolvedCwd = inspection.cwd?.trim() || null;
    } catch {
      resolvedCwd = null;
    }
  } else if (!resolvedCwd && options.host.config.kind === "ssh") {
    try {
      const remote = await readRemoteAgySessionTranscript(options.host.config, bareCid, {
        turns: 1,
      });
      resolvedCwd = remote?.session.cwd?.trim() || null;
    } catch {
      resolvedCwd = null;
    }
  }

  if (!resolvedCwd) return null;

  return await loadAcpSession(options.userId, options.host, bareCid, resolvedCwd, {
    requireImageInput: options.requireImageInput,
    launchOverride: options.launchOverride,
  });
}
