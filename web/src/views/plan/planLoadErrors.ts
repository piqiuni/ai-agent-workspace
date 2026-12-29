export type PlanLoadErrorKind =
  | 'missing_project'
  | 'workspace_not_configured'
  | 'github_repo_not_configured'
  | 'pm_unconfigured'
  | 'error';

export interface ClassifiedPlanLoadError {
  kind: PlanLoadErrorKind;
  code: string | null;
  status: number | null;
  message: string;
}

function readErrorMeta(cause: unknown): {
  status: number | null;
  code: string | null;
  message: string;
} {
  if (!cause || typeof cause !== 'object') {
    return {
      status: null,
      code: null,
      message: typeof cause === 'string' ? cause.trim() : '',
    };
  }
  const obj = cause as {
    status?: unknown;
    code?: unknown;
    message?: unknown;
    payload?: { code?: unknown; error?: { code?: unknown; message?: unknown } | unknown };
  };
  const status = typeof obj.status === 'number' && Number.isFinite(obj.status) ? obj.status : null;
  const nestedError =
    obj.payload?.error && typeof obj.payload.error === 'object'
      ? (obj.payload.error as { code?: unknown; message?: unknown })
      : null;
  const rawCode =
    (typeof obj.code === 'string' && obj.code.trim()) ||
    (typeof obj.payload?.code === 'string' && obj.payload.code.trim()) ||
    (typeof nestedError?.code === 'string' && nestedError.code.trim()) ||
    null;
  const rawMessage =
    (typeof obj.message === 'string' && obj.message.trim()) ||
    (typeof nestedError?.message === 'string' && nestedError.message.trim()) ||
    (typeof obj.payload?.error === 'string' && obj.payload.error.trim()) ||
    '';
  return { status, code: rawCode, message: rawMessage };
}

/** Classifies PM load failures: a missing project/definition is onboarding, not an error. */
export function isMissingProjectError(cause: unknown): boolean {
  if (!cause || typeof cause !== 'object') return false;
  const { status, code, message } = readErrorMeta(cause);
  if (status === 404) return true;
  const text = `${code ?? ''} ${message}`;
  return /not[ _-]?found|missing[ _-]?definition|no project definition|项目不存在|未找到/i.test(text);
}

/**
 * Distinguishes unconfigured PM data sources (missing verified local workspace,
 * missing githubRepo, missing definition selection) from real API/network failures
 * while preserving the real backend error code, status, and message.
 */
export function classifyPlanLoadError(cause: unknown): ClassifiedPlanLoadError {
  const { status, code, message } = readErrorMeta(cause);
  const combined = `${code ?? ''} ${message}`;

  if (
    code === 'github_repo_not_configured' ||
    /configure githubrepo|githubrepo is required/i.test(combined)
  ) {
    return { kind: 'github_repo_not_configured', code: code ?? 'github_repo_not_configured', status, message };
  }

  if (
    code === 'workspace_not_configured' ||
    code === 'config_source_ambiguous' ||
    /local workspace root is required|verified local root required|no verified workspace|project has no verified workspace|definitionworkspaceid is required/i.test(combined)
  ) {
    return { kind: 'workspace_not_configured', code: code ?? 'workspace_not_configured', status, message };
  }

  if (
    code === 'pm_unconfigured' ||
    code === 'project_definition_required' ||
    /no explicit markdown definition workspace|select.*definition source|pm_unconfigured/i.test(combined)
  ) {
    return { kind: 'pm_unconfigured', code: code ?? 'pm_unconfigured', status, message };
  }

  if (isMissingProjectError(cause)) {
    return { kind: 'missing_project', code: code ?? 'not_found', status, message };
  }

  return { kind: 'error', code, status, message };
}

export function isUnconfiguredPlanKind(kind: PlanLoadErrorKind): boolean {
  return (
    kind === 'workspace_not_configured' ||
    kind === 'github_repo_not_configured' ||
    kind === 'pm_unconfigured'
  );
}

export function formatPlanErrorDetail(
  classified: ClassifiedPlanLoadError,
  fallback: string,
): string {
  const tags: string[] = [];
  if (classified.status !== null) tags.push(`HTTP ${classified.status}`);
  if (classified.code) tags.push(classified.code);
  const prefix = tags.length > 0 ? `[${tags.join(' · ')}] ` : '';
  const body = classified.message || fallback;
  return `${prefix}${body}`;
}
