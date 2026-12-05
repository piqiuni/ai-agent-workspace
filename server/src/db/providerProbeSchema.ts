import type { DatabaseSync } from "node:sqlite";
import type {
  ProviderId,
  ProviderLoginStatus,
  ProviderProbe,
  ProviderProbeAvailability,
  ProviderProbeErrorKind,
} from "../contracts.js";

/**
 * Persistent cache of bounded CLI availability and login-status probes.
 * Stores strictly sanitized enum/status metadata — never raw CLI output,
 * account identifiers, OAuth tokens, or API keys.
 *
 * Idempotent: safe to call on every Gateway startup and in tests.
 */
export function ensureProviderProbeSchema(database: DatabaseSync): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS host_provider_probes (
  user_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('codex', 'claude-code', 'agy')),
  availability TEXT NOT NULL CHECK (availability IN ('available', 'missing', 'unsupported', 'unknown')),
  version TEXT,
  login_status TEXT CHECK (login_status IS NULL OR login_status IN ('authenticated', 'unauthenticated', 'unknown')),
  error TEXT,
  error_kind TEXT,
  checked_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, host_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_host_provider_probes_user_host
  ON host_provider_probes(user_id, host_id);
`);
}

interface PersistedProviderProbeRow {
  provider: ProviderId;
  availability: ProviderProbeAvailability;
  version: string | null;
  login_status: ProviderLoginStatus | null;
  error: string | null;
  error_kind: ProviderProbeErrorKind | null;
  checked_at: number;
  expires_at: number;
}

export function upsertPersistedProviderProbe(
  database: DatabaseSync,
  userId: string,
  hostId: string,
  probe: ProviderProbe,
): void {
  database
    .prepare(
      `INSERT INTO host_provider_probes (
        user_id,
        host_id,
        provider,
        availability,
        version,
        login_status,
        error,
        error_kind,
        checked_at,
        expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, host_id, provider) DO UPDATE SET
        availability = excluded.availability,
        version = excluded.version,
        login_status = excluded.login_status,
        error = excluded.error,
        error_kind = excluded.error_kind,
        checked_at = excluded.checked_at,
        expires_at = excluded.expires_at`,
    )
    .run(
      userId,
      hostId,
      probe.provider,
      probe.availability,
      probe.version ?? null,
      probe.loginStatus ?? null,
      probe.error ?? null,
      probe.errorKind ?? null,
      probe.probedAt,
      probe.expiresAt,
    );
}

export function getPersistedProviderProbe(
  database: DatabaseSync,
  userId: string,
  hostId: string,
  provider: ProviderId,
): ProviderProbe | null {
  const row = database
    .prepare(
      `SELECT provider, availability, version, login_status, error, error_kind, checked_at, expires_at
       FROM host_provider_probes
       WHERE user_id = ? AND host_id = ? AND provider = ?`,
    )
    .get(userId, hostId, provider) as PersistedProviderProbeRow | undefined;

  if (!row) return null;
  return {
    provider: row.provider,
    availability: row.availability,
    version: row.version ?? null,
    loginStatus: row.login_status ?? null,
    probedAt: Number(row.checked_at),
    expiresAt: Number(row.expires_at),
    error: row.error ?? null,
    errorKind: row.error_kind ?? null,
  };
}

export function deletePersistedProviderProbes(
  database: DatabaseSync,
  userId: string,
  hostId: string,
): void {
  database
    .prepare("DELETE FROM host_provider_probes WHERE user_id = ? AND host_id = ?")
    .run(userId, hostId);
}
