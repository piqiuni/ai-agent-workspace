import type { ProviderId } from "./contracts.js";
import {
  deleteProfileHostBindingTransactional,
  deleteProfileRow,
  getProfileRow,
  insertProfileRow,
  listBindingsForProfile,
  listBindingsForUser,
  listProfileRows,
  recordProfileApplyTransactional,
  updateProfileRowTransactional,
  upsertProfileHostBindingTransactional,
  type ProfileHostBindingRow,
  type ProfileRow,
} from "./db/profiles.js";
import {
  PROFILE_DIGEST_PATTERN,
  PROFILE_SCHEMA_VERSION,
  generateProfileId,
  parseProfileInput,
  type ProfileReferenceFields,
  type ProfileSyncableFields,
  type ProfileUnknownField,
} from "./profileContract.js";

/**
 * ADR 0015 & ADR 0024: ProfileV1 business layer.
 * - Independent opaque UUID (`profile:v1:<uuid-v4>`)
 * - Monotonic integer revision & domain-separated canonical digest
 * - Explicit conflict resolution (`409 profile_revision_conflict`), never LWW
 * - Path declarations stay `unresolved` (Hub never stats, reads, or creates dirs)
 */

export interface ProfileHostBindingView {
  hostId: string;
  profileId: string;
  boundRevision: number;
  boundAt: number;
  lastAppliedAt: number | null;
  lastApplyStatus: "applied" | "failed" | "skipped" | null;
  lastApplyDigest: string | null;
  lastApplyError: string | null;
}

export interface ProfileWorkspacePathDeclaration {
  path: string;
  status: "unresolved";
}

export interface ProfileView {
  id: string;
  schemaVersion: typeof PROFILE_SCHEMA_VERSION;
  providerId: ProviderId;
  displayName: string;
  revision: number;
  digest: string;
  syncable: ProfileSyncableFields;
  reference: ProfileReferenceFields;
  unknownFields: ProfileUnknownField[];
  pathDeclarations: ProfileWorkspacePathDeclaration[];
  hostBindings: ProfileHostBindingView[];
  createdAt: number;
  updatedAt: number;
}

export interface ProfileRevisionConflictDetail {
  profileId: string;
  expectedRevision: number;
  currentRevision: number;
  currentDigest: string;
  incomingDigest: string;
  resolution: "explicit_user_choice_required";
}

export type ProfileStoreFailureStatus = 400 | 404 | 409;

export interface ProfileStoreFailure<
  Status extends ProfileStoreFailureStatus = ProfileStoreFailureStatus,
> {
  ok: false;
  httpStatus: Status;
  code: string;
  error: string;
  field?: string;
  classification?: "local-only" | "authorization";
  conflict?: ProfileRevisionConflictDetail;
}

export type ProfileStoreResult<T, Status extends ProfileStoreFailureStatus = ProfileStoreFailureStatus> =
  | ({ ok: true } & T)
  | ProfileStoreFailure<Status>;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const MAX_HOST_ID_LENGTH = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toBindingView(row: ProfileHostBindingRow): ProfileHostBindingView {
  return {
    hostId: row.hostId,
    profileId: row.profileId,
    boundRevision: row.boundRevision,
    boundAt: row.boundAt,
    lastAppliedAt: row.lastAppliedAt,
    lastApplyStatus: row.lastApplyStatus,
    lastApplyDigest: row.lastApplyDigest,
    lastApplyError: row.lastApplyError,
  };
}

function toProfileView(row: ProfileRow, bindings: readonly ProfileHostBindingRow[]): ProfileView {
  // ADR 0015 §3: Path declarations are never verified, read, or created by Hub.
  const workspacePaths = Array.isArray(row.reference.workspacePaths)
    ? row.reference.workspacePaths
    : [];
  return {
    id: row.id,
    schemaVersion: row.schemaVersion,
    providerId: row.providerId,
    displayName: row.displayName,
    revision: row.revision,
    digest: row.digest,
    syncable: row.syncable,
    reference: row.reference,
    unknownFields: row.unknownFields,
    pathDeclarations: workspacePaths.map((declaredPath) => ({
      path: declaredPath,
      status: "unresolved",
    })),
    hostBindings: bindings.map(toBindingView),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function fail<Status extends ProfileStoreFailureStatus>(
  httpStatus: Status,
  code: string,
  error: string,
  extra: Partial<Pick<ProfileStoreFailure<Status>, "field" | "classification" | "conflict">> = {},
): ProfileStoreFailure<Status> {
  return { ok: false, httpStatus, code, error, ...extra };
}

export function listProfiles(userId: string): ProfileView[] {
  const rows = listProfileRows(userId);
  const allBindings = listBindingsForUser(userId);
  const bindingsByProfile = new Map<string, ProfileHostBindingRow[]>();
  for (const binding of allBindings) {
    const existing = bindingsByProfile.get(binding.profileId);
    if (existing) existing.push(binding);
    else bindingsByProfile.set(binding.profileId, [binding]);
  }
  return rows.map((row) => toProfileView(row, bindingsByProfile.get(row.id) ?? []));
}

export function getProfile(
  userId: string,
  profileId: string,
): ProfileStoreResult<{ profile: ProfileView }, 404> {
  const row = getProfileRow(userId, profileId);
  if (!row) {
    return fail(404, "profile_not_found", "profile was not found for this owner");
  }
  const bindings = listBindingsForProfile(userId, row.id);
  return { ok: true, profile: toProfileView(row, bindings) };
}

export function createProfile(
  userId: string,
  input: unknown,
  now = Date.now(),
): ProfileStoreResult<{ profile: ProfileView }, 400> {
  const parsed = parseProfileInput(input);
  if (!parsed.ok) {
    return fail(400, parsed.code, parsed.error, {
      ...(parsed.field ? { field: parsed.field } : {}),
      ...(parsed.classification ? { classification: parsed.classification } : {}),
    });
  }
  const id = generateProfileId();
  const row = insertProfileRow({
    id,
    userId,
    content: parsed.content,
    digest: parsed.digest,
    now,
  });
  return { ok: true, profile: toProfileView(row, []) };
}

export interface UpdateProfileResult {
  profile: ProfileView;
  unchanged: boolean;
  converged?: boolean;
}

export function updateProfile(
  userId: string,
  profileId: string,
  input: unknown,
  now = Date.now(),
): ProfileStoreResult<UpdateProfileResult, 400 | 404 | 409> {
  if (!isRecord(input)) {
    return fail(400, "profile_validation_failed", "profile update payload must be a JSON object");
  }
  const expectedRevision = input.expectedRevision;
  if (
    typeof expectedRevision !== "number" ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 1
  ) {
    return fail(
      400,
      "profile_expected_revision_required",
      "expectedRevision must be a positive integer",
      { field: "expectedRevision" },
    );
  }

  let expectedDigest: string | undefined;
  if (input.expectedDigest !== undefined) {
    if (typeof input.expectedDigest !== "string" || !PROFILE_DIGEST_PATTERN.test(input.expectedDigest)) {
      return fail(
        400,
        "profile_validation_failed",
        "expectedDigest must be a 64-character lowercase hex SHA-256 digest",
        { field: "expectedDigest" },
      );
    }
    expectedDigest = input.expectedDigest;
  }

  const parsed = parseProfileInput(input, { allowUpdateEnvelopeKeys: true });
  if (!parsed.ok) {
    return fail(400, parsed.code, parsed.error, {
      ...(parsed.field ? { field: parsed.field } : {}),
      ...(parsed.classification ? { classification: parsed.classification } : {}),
    });
  }

  const outcome = updateProfileRowTransactional({
    userId,
    profileId,
    expectedRevision,
    expectedDigest,
    content: parsed.content,
    incomingDigest: parsed.digest,
    now,
  });

  if (outcome.outcome === "not_found") {
    return fail(404, "profile_not_found", "profile was not found for this owner");
  }
  if (outcome.outcome === "conflict") {
    return fail(
      409,
      "profile_revision_conflict",
      "profile revision conflict: explicit resolution required",
      {
        conflict: {
          profileId,
          expectedRevision,
          currentRevision: outcome.currentRevision,
          currentDigest: outcome.currentDigest,
          incomingDigest: outcome.incomingDigest,
          resolution: "explicit_user_choice_required",
        },
      },
    );
  }

  const bindings = listBindingsForProfile(userId, outcome.row.id);
  if (outcome.outcome === "unchanged") {
    return {
      ok: true,
      profile: toProfileView(outcome.row, bindings),
      unchanged: true,
      ...(outcome.converged ? { converged: true } : {}),
    };
  }
  return {
    ok: true,
    profile: toProfileView(outcome.row, bindings),
    unchanged: false,
  };
}

export function deleteProfile(
  userId: string,
  profileId: string,
): ProfileStoreResult<{ deleted: true; profileId: string }, 404> {
  const deleted = deleteProfileRow(userId, profileId);
  if (!deleted) {
    return fail(404, "profile_not_found", "profile was not found for this owner");
  }
  return { ok: true, deleted: true, profileId };
}

export function bindProfileToHost(
  userId: string,
  profileId: string,
  input: unknown,
  now = Date.now(),
): ProfileStoreResult<{ binding: ProfileHostBindingView; profile: ProfileView }, 400 | 404> {
  if (!isRecord(input) || typeof input.hostId !== "string") {
    return fail(400, "profile_validation_failed", "hostId must be a non-empty string", {
      field: "hostId",
    });
  }
  const hostId = input.hostId.trim();
  if (
    hostId.length === 0 ||
    hostId.length > MAX_HOST_ID_LENGTH ||
    CONTROL_CHAR_PATTERN.test(hostId)
  ) {
    return fail(400, "profile_validation_failed", "hostId must be a valid host identifier", {
      field: "hostId",
    });
  }

  const outcome = upsertProfileHostBindingTransactional({
    userId,
    profileId,
    hostId,
    now,
  });
  if (outcome.outcome === "profile_not_found") {
    return fail(404, "profile_not_found", "profile was not found for this owner");
  }
  if (outcome.outcome === "host_not_found") {
    return fail(404, "host_not_found", "host was not found for this owner");
  }
  const bindings = listBindingsForProfile(userId, outcome.profile.id);
  return {
    ok: true,
    binding: toBindingView(outcome.binding),
    profile: toProfileView(outcome.profile, bindings),
  };
}

export function unbindProfileFromHost(
  userId: string,
  profileId: string,
  hostId: string,
): ProfileStoreResult<
  { unbound: true; profileId: string; hostId: string; profile: ProfileView },
  404
> {
  const outcome = deleteProfileHostBindingTransactional({ userId, profileId, hostId });
  if (outcome.outcome === "profile_not_found") {
    return fail(404, "profile_not_found", "profile was not found for this owner");
  }
  if (outcome.outcome === "binding_not_found") {
    return fail(404, "profile_binding_not_found", "profile host binding was not found");
  }
  const bindings = listBindingsForProfile(userId, outcome.profile.id);
  return {
    ok: true,
    unbound: true,
    profileId,
    hostId,
    profile: toProfileView(outcome.profile, bindings),
  };
}

export function recordProfileApplication(
  userId: string,
  profileId: string,
  input: {
    hostId: string;
    revision: number;
    digest: string;
    status: "applied" | "failed" | "skipped";
    error?: string | null;
  },
  now = Date.now(),
): ProfileStoreResult<{ binding: ProfileHostBindingView }, 404> {
  const outcome = recordProfileApplyTransactional({
    userId,
    profileId,
    hostId: input.hostId,
    revision: input.revision,
    digest: input.digest,
    status: input.status,
    error: input.error,
    now,
  });
  if (outcome.outcome === "profile_not_found") {
    return fail(404, "profile_not_found", "profile was not found for this owner");
  }
  if (outcome.outcome === "host_not_found") {
    return fail(404, "host_not_found", "host was not found for this owner");
  }
  return { ok: true, binding: toBindingView(outcome.binding) };
}
