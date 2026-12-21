import {
  HostFilesError,
  listHostDirectoryEntries,
  type HostDirectoryListing,
  type RemoteRunnerFn,
} from "./hostFiles.js";
import type { HostConfig } from "./db.js";
import type { WorkspaceVerificationContext } from "./contracts.js";

/**
 * Metadata-only directory preview for a Workspace that is not writable yet.
 *
 * This deliberately does not mint path authority: callers cannot ask for an
 * arbitrary path, cannot read file contents, and cannot use the result for a
 * session, terminal, media read or write. It only proves that the registered
 * Workspace cwd exists and shows a bounded top-level listing so a user can
 * decide whether to verify the mapping.
 */

export type WorkspacePreviewVerificationState =
  | "verified"
  | "unverified"
  | "failed";

export interface WorkspacePreviewEntry {
  name: string;
  kind: "dir" | "file" | "symlink";
  size: number | null;
  mtimeMs: number | null;
}

export interface WorkspacePreviewSummary {
  entryCount: number;
  directoryCount: number;
  fileCount: number;
  symlinkCount: number;
  totalFileBytes: number;
  truncated: boolean;
}

export interface WorkspaceReadOnlyPreview {
  revision: "workspace-readonly-preview-v1";
  readOnly: true;
  pathAuthority: "preview_only";
  writeAuthority: "none";
  automaticWrite: false;
  workspaceId: string;
  hostId: string;
  cwd: string;
  verification: {
    state: WorkspacePreviewVerificationState;
    errorCode: string | null;
    error: string | null;
    context: WorkspaceVerificationContext;
  };
  summary: WorkspacePreviewSummary;
  entries: WorkspacePreviewEntry[];
  sampledAt: number;
  boundaries: {
    topLevelOnly: true;
    fileContents: false;
    recursiveTraversal: false;
    arbitraryPathInput: false;
    sessionAuthority: false;
    terminalAuthority: false;
    writeAuthority: false;
  };
}

export class WorkspacePreviewError extends Error {
  constructor(
    readonly status: number,
    readonly code:
      | "invalid_path"
      | "not_found"
      | "unreadable"
      | "timeout"
      | "platform_unsupported"
      | "host_offline"
      | "upstream_failed",
    message: string,
  ) {
    super(message);
    this.name = "WorkspacePreviewError";
  }
}

const PREVIEW_LIMIT = 80;

function broadRoot(value: string): boolean {
  const normalized = value.replace(/\\/g, "/");
  return (
    normalized === "/" ||
    /^[A-Za-z]:\/?$/.test(normalized) ||
    /^\/\/[^/]+\/[^/]+\/?$/.test(normalized)
  );
}

function verificationState(
  state: string | null | undefined,
): WorkspacePreviewVerificationState {
  if (state === "verified") return "verified";
  if (state === "failed") return "failed";
  return "unverified";
}

function safeName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 255 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function summaryOf(
  entries: readonly Pick<WorkspacePreviewEntry, "kind" | "size">[],
  truncated: boolean,
): WorkspacePreviewSummary {
  let directoryCount = 0;
  let fileCount = 0;
  let symlinkCount = 0;
  let totalFileBytes = 0;
  for (const entry of entries) {
    if (entry.kind === "dir") directoryCount += 1;
    else if (entry.kind === "symlink") symlinkCount += 1;
    else {
      fileCount += 1;
      totalFileBytes += entry.size ?? 0;
    }
  }
  return {
    entryCount: entries.length,
    directoryCount,
    fileCount,
    symlinkCount,
    totalFileBytes,
    truncated,
  };
}

export async function buildWorkspaceReadOnlyPreview(
  input: {
    workspaceId: string;
    hostId: string;
    cwd: string;
    mapping: {
      state: string;
      errorCode: string | null;
      error: string | null;
    } | null;
    verificationContext?: WorkspaceVerificationContext;
  },
  config: HostConfig,
  options: {
    runRemoteAsync?: RemoteRunnerFn;
  } = {},
): Promise<WorkspaceReadOnlyPreview> {
  if (config.enabled === false) {
    throw new WorkspacePreviewError(409, "host_offline", "Host is disabled");
  }
  if (config.kind !== "local" && config.kind !== "ssh") {
    throw new WorkspacePreviewError(
      409,
      "platform_unsupported",
      "Read-only directory preview is available only for local and SSH Hosts",
    );
  }
  const cwd = String(input.cwd ?? "").trim();
  if (
    !cwd ||
    cwd.length > 4096 ||
    /[\u0000-\u001f\u007f]/.test(cwd) ||
    cwd.split(/[\\/]+/).some((part) => part === "..") ||
    !(cwd.startsWith("/") || /^[A-Za-z]:[\\/]/.test(cwd) || /^\\\\[^\\]+\\[^\\]+/.test(cwd))
  ) {
    throw new WorkspacePreviewError(
      400,
      "invalid_path",
      "Workspace cwd is not a bounded absolute path",
    );
  }
  if (broadRoot(cwd)) {
    throw new WorkspacePreviewError(
      403,
      "invalid_path",
      "Workspace cwd is a broad filesystem root",
    );
  }

  let listing: HostDirectoryListing;
  try {
    listing = await listHostDirectoryEntries(config, cwd, {
      limit: PREVIEW_LIMIT,
      runRemoteAsync: options.runRemoteAsync,
    });
  } catch (error) {
    if (error instanceof HostFilesError) {
      const code =
        error.code === "invalid_path" || error.code === "not_found"
          ? "not_found"
          : error.code === "timeout"
            ? "timeout"
            : error.code === "platform_unsupported"
              ? "platform_unsupported"
              : error.code === "unreadable"
                ? "unreadable"
                : "upstream_failed";
      throw new WorkspacePreviewError(error.status, code, error.message);
    }
    throw new WorkspacePreviewError(
      502,
      "upstream_failed",
      "Could not read the Workspace directory",
    );
  }

  const entries = listing.entries
    .filter((entry) => safeName(entry.name))
    .slice(0, PREVIEW_LIMIT)
    .map((entry) => ({
      name: entry.name,
      kind: entry.kind,
      size: entry.kind === "dir" ? null : entry.size,
      mtimeMs: entry.mtimeMs,
    }));

  return {
    revision: "workspace-readonly-preview-v1",
    readOnly: true,
    pathAuthority: "preview_only",
    writeAuthority: "none",
    automaticWrite: false,
    workspaceId: input.workspaceId,
    hostId: input.hostId,
    cwd: listing.path,
    verification: {
      state: verificationState(input.mapping?.state),
      errorCode: input.mapping?.errorCode ?? null,
      error: input.mapping?.error ?? null,
      context:
        input.verificationContext ??
        {
          state: verificationState(input.mapping?.state),
          reasonCode: input.mapping?.errorCode ?? "path_unverified",
          verifiedHostId: null,
          verifiedHostName: null,
          conflictingWorkspaceId: null,
        },
    },
    summary: summaryOf(entries, listing.truncated),
    entries,
    sampledAt: Date.now(),
    boundaries: {
      topLevelOnly: true,
      fileContents: false,
      recursiveTraversal: false,
      arbitraryPathInput: false,
      sessionAuthority: false,
      terminalAuthority: false,
      writeAuthority: false,
    },
  };
}
