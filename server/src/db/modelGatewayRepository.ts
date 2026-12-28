import type { DatabaseSync } from "node:sqlite";
import { ModelGatewayError } from "../modelGateway/errors.js";
import type {
  ModelAuthMode,
  ModelDescriptor,
  ModelEndpointRecord,
  ModelEndpointRepository,
  ModelEndpointTimeouts,
  ModelNetworkClass,
  ModelProtocol,
  StoredModelCredential,
} from "../modelGateway/types.js";
import { MODEL_ENDPOINT_SCHEMA_VERSION } from "../modelGateway/types.js";
import {
  isModelAuthMode,
  isModelNetworkClass,
  isModelProtocol,
  normalizeModelDescriptors,
  normalizeTimeouts,
} from "../modelGateway/validation.js";

type EndpointRow = Record<string, unknown> & {
  user_id?: string;
  id?: string;
  schema_version?: string;
  display_name?: string;
  protocol?: string;
  base_url?: string;
  network_class?: string;
  auth_mode?: string;
  enabled?: number;
  revision?: number;
  credential_revision?: number | null;
  credential_hint?: string | null;
  provider_account_id?: string | null;
  models_json?: string;
  timeouts_json?: string;
  created_at?: number;
  updated_at?: number;
};

type CredentialRow = Record<string, unknown> & {
  user_id?: string;
  endpoint_id?: string;
  revision?: number;
  envelope?: string;
  hint?: string;
  updated_at?: number;
};

function corruptEndpoint(): never {
  throw new ModelGatewayError(
    500,
    "model_endpoint_corrupt",
    "Stored model endpoint data is corrupt",
  );
}

function parseJsonText(raw: unknown): unknown {
  if (typeof raw !== "string") corruptEndpoint();
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    corruptEndpoint();
  }
}

function parseStoredModels(raw: unknown): ModelDescriptor[] {
  try {
    return normalizeModelDescriptors(parseJsonText(raw));
  } catch (error) {
    if (error instanceof ModelGatewayError && error.code === "model_endpoint_corrupt") throw error;
    corruptEndpoint();
  }
}

function parseStoredTimeouts(raw: unknown): ModelEndpointTimeouts {
  try {
    const parsed = parseJsonText(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) corruptEndpoint();
    return normalizeTimeouts(parsed);
  } catch (error) {
    if (error instanceof ModelGatewayError && error.code === "model_endpoint_corrupt") throw error;
    corruptEndpoint();
  }
}

function mapEndpoint(row: EndpointRow): ModelEndpointRecord {
  if (
    typeof row.user_id !== "string" ||
    typeof row.id !== "string" ||
    row.schema_version !== MODEL_ENDPOINT_SCHEMA_VERSION ||
    typeof row.display_name !== "string" ||
    typeof row.protocol !== "string" ||
    typeof row.base_url !== "string" ||
    typeof row.network_class !== "string" ||
    typeof row.auth_mode !== "string" ||
    !isModelProtocol(row.protocol) ||
    !isModelNetworkClass(row.network_class) ||
    !isModelAuthMode(row.auth_mode) ||
    (row.enabled !== 0 && row.enabled !== 1) ||
    typeof row.revision !== "number" ||
    !Number.isSafeInteger(row.revision) ||
    row.revision < 1 ||
    (row.credential_revision !== null &&
      (typeof row.credential_revision !== "number" ||
        !Number.isSafeInteger(row.credential_revision) ||
        row.credential_revision < 1)) ||
    (row.credential_hint !== null && typeof row.credential_hint !== "string") ||
    (row.provider_account_id !== undefined &&
      row.provider_account_id !== null &&
      typeof row.provider_account_id !== "string") ||
    (row.credential_revision === null) !== (row.credential_hint === null) ||
    typeof row.created_at !== "number" ||
    typeof row.updated_at !== "number"
  ) {
    corruptEndpoint();
  }
  return {
    userId: row.user_id,
    id: row.id,
    schemaVersion: MODEL_ENDPOINT_SCHEMA_VERSION,
    displayName: row.display_name,
    protocol: row.protocol as ModelProtocol,
    baseUrl: row.base_url,
    networkClass: row.network_class as ModelNetworkClass,
    authMode: row.auth_mode as ModelAuthMode,
    enabled: row.enabled === 1,
    revision: row.revision,
    credentialRevision: row.credential_revision,
    credentialHint: row.credential_hint,
    providerAccountId: row.provider_account_id ?? null,
    models: parseStoredModels(row.models_json),
    timeouts: parseStoredTimeouts(row.timeouts_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapCredential(row: CredentialRow): StoredModelCredential {
  if (
    typeof row.user_id !== "string" ||
    typeof row.endpoint_id !== "string" ||
    typeof row.revision !== "number" ||
    !Number.isSafeInteger(row.revision) ||
    row.revision < 1 ||
    typeof row.envelope !== "string" ||
    !row.envelope ||
    typeof row.hint !== "string" ||
    typeof row.updated_at !== "number"
  ) {
    throw new ModelGatewayError(500, "credential_corrupt", "Stored model credential is corrupt");
  }
  return {
    userId: row.user_id,
    endpointId: row.endpoint_id,
    revision: row.revision,
    envelope: row.envelope,
    hint: row.hint,
    updatedAt: row.updated_at,
  };
}

const ENDPOINT_SELECT = `
SELECT
  e.user_id, e.id, e.schema_version, e.display_name, e.protocol, e.base_url,
  e.network_class, e.auth_mode, e.enabled, e.revision, e.credential_revision,
  e.provider_account_id, c.hint AS credential_hint, e.models_json, e.timeouts_json,
  e.created_at, e.updated_at
FROM model_gateway_endpoints AS e
LEFT JOIN model_gateway_credentials AS c
  ON c.user_id = e.user_id AND c.endpoint_id = e.id
`;

/**
 * SQLite repository for the model-gateway domain. All write methods are
 * transaction-safe when the caller wraps a read/validate/write sequence in
 * `transaction`, which opens `BEGIN IMMEDIATE` to serialize concurrent writers.
 */
export class SqliteModelEndpointRepository implements ModelEndpointRepository {
  private transactionDepth = 0;

  constructor(private readonly database: DatabaseSync) {}

  transaction<T>(operation: () => T): T {
    if (this.transactionDepth > 0) return operation();
    this.database.exec("BEGIN IMMEDIATE");
    this.transactionDepth += 1;
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the original domain/database error.
      }
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  listEndpoints(
    userId: string,
    options: { limit?: number; offset?: number } = {},
  ): ModelEndpointRecord[] {
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 200 ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    ) {
      throw new ModelGatewayError(400, "invalid_list_options", "Invalid endpoint list options");
    }
    const rows = this.database
      .prepare(
        `${ENDPOINT_SELECT}
         WHERE e.user_id = ?
         ORDER BY e.updated_at DESC, e.id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(userId, limit, offset) as EndpointRow[];
    return rows.map(mapEndpoint);
  }

  getEndpoint(userId: string, endpointId: string): ModelEndpointRecord | null {
    const row = this.database
      .prepare(`${ENDPOINT_SELECT} WHERE e.user_id = ? AND e.id = ?`)
      .get(userId, endpointId) as EndpointRow | undefined;
    return row ? mapEndpoint(row) : null;
  }

  insertEndpoint(
    endpoint: ModelEndpointRecord,
    credential: StoredModelCredential | null,
  ): void {
    this.transaction(() => {
      if (
        (credential && endpoint.credentialRevision !== credential.revision) ||
        (!credential && endpoint.credentialRevision !== null)
      ) {
        throw new ModelGatewayError(500, "internal_error", "Credential revision mismatch");
      }
      try {
        this.database
          .prepare(
            `INSERT INTO model_gateway_endpoints (
               user_id, id, schema_version, display_name, protocol, base_url,
               network_class, auth_mode, enabled, revision, credential_revision,
               provider_account_id, models_json, timeouts_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            endpoint.userId,
            endpoint.id,
            endpoint.schemaVersion,
            endpoint.displayName,
            endpoint.protocol,
            endpoint.baseUrl,
            endpoint.networkClass,
            endpoint.authMode,
            endpoint.enabled ? 1 : 0,
            endpoint.revision,
            endpoint.credentialRevision,
            endpoint.providerAccountId ?? null,
            JSON.stringify(endpoint.models),
            JSON.stringify(endpoint.timeouts),
            endpoint.createdAt,
            endpoint.updatedAt,
          );
      } catch (error) {
        if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) {
          throw new ModelGatewayError(409, "endpoint_id_collision", "Endpoint already exists");
        }
        throw error;
      }
      if (credential) {
        this.database
          .prepare(
            `INSERT INTO model_gateway_credentials
               (user_id, endpoint_id, revision, envelope, hint, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            credential.userId,
            credential.endpointId,
            credential.revision,
            credential.envelope,
            credential.hint,
            credential.updatedAt,
          );
      }
    });
  }

  replaceEndpoint(endpoint: ModelEndpointRecord, expectedRevision: number): boolean {
    return this.transaction(() => {
      const result = this.database
        .prepare(
          `UPDATE model_gateway_endpoints
           SET display_name = ?, protocol = ?, base_url = ?, network_class = ?,
               auth_mode = ?, enabled = ?, provider_account_id = ?, models_json = ?,
               timeouts_json = ?, revision = ?, updated_at = ?
           WHERE user_id = ? AND id = ? AND revision = ?`,
        )
        .run(
          endpoint.displayName,
          endpoint.protocol,
          endpoint.baseUrl,
          endpoint.networkClass,
          endpoint.authMode,
          endpoint.enabled ? 1 : 0,
          endpoint.providerAccountId ?? null,
          JSON.stringify(endpoint.models),
          JSON.stringify(endpoint.timeouts),
          endpoint.revision,
          endpoint.updatedAt,
          endpoint.userId,
          endpoint.id,
          expectedRevision,
        );
      return Number(result.changes) === 1;
    });
  }

  setCredential(
    endpoint: ModelEndpointRecord,
    credential: StoredModelCredential,
    expectedRevision: number,
    expectedCredentialRevision: number | null,
  ): boolean {
    return this.transaction(() => {
      if (
        credential.userId !== endpoint.userId ||
        credential.endpointId !== endpoint.id ||
        credential.revision !== endpoint.credentialRevision
      ) {
        throw new ModelGatewayError(500, "internal_error", "Credential owner mismatch");
      }
      const existing = this.getCredentialRow(endpoint.userId, endpoint.id);
      const currentCredentialRevision = existing ? Number(existing.revision) : null;
      if (currentCredentialRevision !== expectedCredentialRevision) return false;
      const result = this.database
        .prepare(
          `UPDATE model_gateway_endpoints
           SET credential_revision = ?, enabled = ?, revision = ?, updated_at = ?
           WHERE user_id = ? AND id = ? AND revision = ?`,
        )
        .run(
          credential.revision,
          endpoint.enabled ? 1 : 0,
          endpoint.revision,
          endpoint.updatedAt,
          endpoint.userId,
          endpoint.id,
          expectedRevision,
        );
      if (Number(result.changes) !== 1) return false;
      this.database
        .prepare(
          `INSERT INTO model_gateway_credentials
             (user_id, endpoint_id, revision, envelope, hint, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, endpoint_id) DO UPDATE SET
             revision = excluded.revision,
             envelope = excluded.envelope,
             hint = excluded.hint,
             updated_at = excluded.updated_at`,
        )
        .run(
          credential.userId,
          credential.endpointId,
          credential.revision,
          credential.envelope,
          credential.hint,
          credential.updatedAt,
        );
      return true;
    });
  }

  clearCredential(
    userId: string,
    endpointId: string,
    nextRevision: number,
    updatedAt: number,
    expectedRevision: number,
    expectedCredentialRevision: number,
  ): boolean {
    return this.transaction(() => {
      const existing = this.getCredentialRow(userId, endpointId);
      if (!existing || Number(existing.revision) !== expectedCredentialRevision) return false;
      const result = this.database
        .prepare(
          `UPDATE model_gateway_endpoints
           SET credential_revision = NULL, enabled = 0, revision = ?, updated_at = ?
           WHERE user_id = ? AND id = ? AND revision = ?`,
        )
        .run(nextRevision, updatedAt, userId, endpointId, expectedRevision);
      if (Number(result.changes) !== 1) return false;
      const deleted = this.database
        .prepare(
          `DELETE FROM model_gateway_credentials
           WHERE user_id = ? AND endpoint_id = ? AND revision = ?`,
        )
        .run(userId, endpointId, expectedCredentialRevision);
      if (Number(deleted.changes) !== 1) {
        throw new ModelGatewayError(500, "internal_error", "Credential delete did not converge");
      }
      return true;
    });
  }

  getCredential(userId: string, endpointId: string): StoredModelCredential | null {
    const row = this.getCredentialRow(userId, endpointId);
    return row ? mapCredential(row) : null;
  }

  deleteEndpoint(userId: string, endpointId: string, expectedRevision: number): boolean {
    const result = this.database
      .prepare(
        `DELETE FROM model_gateway_endpoints
         WHERE user_id = ? AND id = ? AND revision = ?`,
      )
      .run(userId, endpointId, expectedRevision);
    return Number(result.changes) === 1;
  }

  private getCredentialRow(userId: string, endpointId: string): CredentialRow | undefined {
    return this.database
      .prepare(
        `SELECT user_id, endpoint_id, revision, envelope, hint, updated_at
         FROM model_gateway_credentials
         WHERE user_id = ? AND endpoint_id = ?`,
      )
      .get(userId, endpointId) as CredentialRow | undefined;
  }
}
