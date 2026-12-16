import type {
  ProfileBindResponse,
  ProfileCreateInput,
  ProfileDeleteResponse,
  ProfileResponse,
  ProfileRevisionConflict,
  ProfileApplyResponse,
  ProfileSyncResponse,
  ProfileTargetsResponse,
  ProfilesListResponse,
  ProfileUnbindResponse,
  ProfileUpdateInput,
  ProfileUpdateResponse,
  CliNativeApplyResponse,
  CliNativeBackupsResponse,
  CliNativeConfigView,
  CliNativePreviewResponse,
  SecretBundleDetailResponse,
  SecretBundlesFilter,
  SecretBundlesListResponse,
} from './types';
import { ApiError, jsonBody, request } from './core';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Extract strongly-typed ADR 0024 §1.4 conflict details from an HTTP 409
 * `profile_revision_conflict` API error. Returns null for unrelated errors.
 */
export function parseProfileRevisionConflict(
  cause: unknown,
): ProfileRevisionConflict | null {
  if (cause instanceof ProfileRevisionConflictError) {
    return cause.conflict;
  }
  if (!(cause instanceof ApiError) || cause.status !== 409) return null;
  const payload = cause.payload;
  if (!isRecord(payload)) return null;
  const code = typeof payload.code === 'string' ? payload.code : cause.code;
  if (code !== 'profile_revision_conflict') return null;
  const raw = payload.conflict;
  if (!isRecord(raw)) return null;
  if (
    typeof raw.profileId !== 'string' ||
    typeof raw.expectedRevision !== 'number' ||
    typeof raw.currentRevision !== 'number' ||
    typeof raw.currentDigest !== 'string' ||
    typeof raw.incomingDigest !== 'string'
  ) {
    return null;
  }
  return {
    profileId: raw.profileId,
    expectedRevision: raw.expectedRevision,
    currentRevision: raw.currentRevision,
    currentDigest: raw.currentDigest,
    incomingDigest: raw.incomingDigest,
    resolution: 'explicit_user_choice_required',
  };
}

/** Strongly-typed 409 `profile_revision_conflict` error (never LWW). */
export class ProfileRevisionConflictError extends ApiError {
  readonly conflict: ProfileRevisionConflict;

  constructor(source: ApiError, conflict: ProfileRevisionConflict) {
    super(source.status, source.message, source.code, source.operationId, source.payload);
    this.name = 'ProfileRevisionConflictError';
    this.conflict = conflict;
  }
}

export const profilesApi = {
  async profiles(): Promise<ProfilesListResponse> {
    return request<ProfilesListResponse>('/profiles');
  },

  async profile(id: string): Promise<ProfileResponse> {
    return request<ProfileResponse>(`/profiles/${encodeURIComponent(id)}`);
  },

  async createProfile(input: ProfileCreateInput): Promise<ProfileResponse> {
    return request<ProfileResponse>('/profiles', jsonBody(input));
  },

  async updateProfile(
    id: string,
    input: ProfileUpdateInput,
  ): Promise<ProfileUpdateResponse> {
    try {
      return await request<ProfileUpdateResponse>(
        `/profiles/${encodeURIComponent(id)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        },
      );
    } catch (cause) {
      const conflict = parseProfileRevisionConflict(cause);
      if (conflict && cause instanceof ApiError) {
        throw new ProfileRevisionConflictError(cause, conflict);
      }
      throw cause;
    }
  },

  async deleteProfile(id: string): Promise<ProfileDeleteResponse> {
    return request<ProfileDeleteResponse>(
      `/profiles/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
  },

  async bindProfileHost(
    profileId: string,
    hostId: string,
  ): Promise<ProfileBindResponse> {
    return request<ProfileBindResponse>(
      `/profiles/${encodeURIComponent(profileId)}/bindings`,
      jsonBody({ hostId }),
    );
  },

  async unbindProfileHost(
    profileId: string,
    hostId: string,
  ): Promise<ProfileUnbindResponse> {
    return request<ProfileUnbindResponse>(
      `/profiles/${encodeURIComponent(profileId)}/bindings/${encodeURIComponent(hostId)}`,
      { method: 'DELETE' },
    );
  },

  async profileTargets(profileId: string): Promise<ProfileTargetsResponse> {
    return request<ProfileTargetsResponse>(
      `/profiles/${encodeURIComponent(profileId)}/targets`,
    );
  },

  async applyProfile(
    profileId: string,
    hostId: string,
    workspaceId?: string | null,
  ): Promise<ProfileApplyResponse> {
    return request<ProfileApplyResponse>(
      `/profiles/${encodeURIComponent(profileId)}/apply`,
      jsonBody({ hostId, workspaceId: workspaceId ?? null, confirmed: true }),
    );
  },
  async syncProfile(profileId: string, hostIds: string[]): Promise<ProfileSyncResponse> {
    return request<ProfileSyncResponse>(
      `/profiles/${encodeURIComponent(profileId)}/sync`,
      jsonBody({ hostIds, confirmed: true }),
    );
  },
  async cliConfig(hostId: string, provider: string): Promise<CliNativeConfigView> {
    return request<CliNativeConfigView>(
      `/hosts/${encodeURIComponent(hostId)}/cli-config/${encodeURIComponent(provider)}`,
    );
  },
  async previewCliConfig(
    hostId: string,
    provider: string,
    fields: Record<string, string>,
  ): Promise<CliNativePreviewResponse> {
    return request<CliNativePreviewResponse>(
      `/hosts/${encodeURIComponent(hostId)}/cli-config/${encodeURIComponent(provider)}/preview`,
      jsonBody({ fields }),
    );
  },
  async applyCliConfig(
    hostId: string,
    provider: string,
    fields: Record<string, string>,
    expectedDigest?: string,
  ): Promise<CliNativeApplyResponse> {
    return request<CliNativeApplyResponse>(
      `/hosts/${encodeURIComponent(hostId)}/cli-config/${encodeURIComponent(provider)}/apply`,
      jsonBody({ fields, expectedDigest, confirmed: true }),
    );
  },
  async cliConfigBackups(
    hostId: string,
    provider: string,
  ): Promise<CliNativeBackupsResponse> {
    return request<CliNativeBackupsResponse>(
      `/hosts/${encodeURIComponent(hostId)}/cli-config/${encodeURIComponent(provider)}/backups`,
    );
  },
  async rollbackCliConfig(
    hostId: string,
    provider: string,
    backupId: string,
  ): Promise<CliNativeApplyResponse> {
    return request<CliNativeApplyResponse>(
      `/hosts/${encodeURIComponent(hostId)}/cli-config/${encodeURIComponent(provider)}/rollback`,
      jsonBody({ backupId, confirmed: true }),
    );
  },
  async applyProfileNative(
    profileId: string,
    hostId: string,
    expectedDigest?: string,
  ): Promise<{
    profile: ProfileResponse['profile'];
    binding: unknown;
    preview: CliNativePreviewResponse;
    apply: CliNativeApplyResponse;
  }> {
    return request(
      `/profiles/${encodeURIComponent(profileId)}/apply-native`,
      jsonBody({ hostId, expectedDigest, confirmed: true }),
    );
  },
  async syncProfileNative(
    profileId: string,
    hostIds: string[],
  ): Promise<{
    profile: ProfileResponse['profile'];
    results: Array<Record<string, unknown>>;
    applied: number;
    skipped: number;
    failed: number;
  }> {
    return request(
      `/profiles/${encodeURIComponent(profileId)}/sync-native`,
      jsonBody({ hostIds, confirmed: true }),
    );
  },
  async secretBundles(
    filter?: SecretBundlesFilter,
  ): Promise<SecretBundlesListResponse> {
    const params = new URLSearchParams();
    if (filter?.scopeType) params.set('scopeType', filter.scopeType);
    if (filter?.scopeId) params.set('scopeId', filter.scopeId);
    const query = params.toString();
    return request<SecretBundlesListResponse>(
      query ? `/secret-bundles?${query}` : '/secret-bundles',
    );
  },
  async secretBundle(bundleId: string): Promise<SecretBundleDetailResponse> {
    return request<SecretBundleDetailResponse>(
      `/secret-bundles/${encodeURIComponent(bundleId)}`,
    );
  },
};
