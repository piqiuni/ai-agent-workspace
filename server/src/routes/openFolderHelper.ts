import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { HostRow } from "../db.js";
import { isHostDisabled } from "../hostDisabled.js";

export type OpenFolderLauncher = (
  targetDir: string,
  platform: NodeJS.Platform,
) => void;

function defaultOpenFolderLauncher(
  targetDir: string,
  platform: NodeJS.Platform,
): void {
  const cmd =
    platform === "win32"
      ? "explorer.exe"
      : platform === "darwin"
        ? "open"
        : "xdg-open";
  const child = spawn(cmd, [targetDir], {
    shell: false,
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.on("error", () => {
    /* ignore detached OS file-manager spawn error */
  });
  child.unref();
}

let openFolderLauncher: OpenFolderLauncher = defaultOpenFolderLauncher;

export function setOpenFolderLauncherForTest(
  launcher: OpenFolderLauncher | null,
): void {
  openFolderLauncher = launcher ?? defaultOpenFolderLauncher;
}

export function launchLocalOpenFolder(
  targetDir: string,
  platform: NodeJS.Platform = process.platform,
): void {
  openFolderLauncher(targetDir, platform);
}

export function isAbsoluteHostPath(value: string): boolean {
  return (
    value.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    /^\\\\[^\\]+\\[^\\]+/.test(value)
  );
}

function isBroadRootDirectory(value: string): boolean {
  const normalized = value.replace(/\\/g, "/");
  return (
    normalized === "/" ||
    /^[A-Za-z]:\/?$/.test(normalized) ||
    /^\/\/[^/]+\/[^/]+\/?$/.test(normalized)
  );
}

export class OpenFolderValidationError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "OpenFolderValidationError";
  }
}

export function validateLocalOpenFolderTarget(
  host: HostRow,
  rawDir: string,
): string {
  if (isHostDisabled(host.config)) {
    throw new OpenFolderValidationError("host is disabled", 409, "host_disabled");
  }
  if (host.config.kind !== "local") {
    throw new OpenFolderValidationError(
      "Opening folder in system file manager is only supported for local hosts",
      409,
      "platform_unsupported",
    );
  }
  const candidate = String(rawDir ?? "").trim();
  if (
    !candidate ||
    candidate.length > 4096 ||
    /[\u0000-\u001f\u007f]/.test(candidate) ||
    !isAbsoluteHostPath(candidate)
  ) {
    throw new OpenFolderValidationError(
      "directory path must be an absolute path without control characters",
      400,
      "invalid_path",
    );
  }
  if (isBroadRootDirectory(candidate)) {
    throw new OpenFolderValidationError(
      "refusing to open broad filesystem root",
      403,
      "forbidden_path",
    );
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidate);
  } catch {
    throw new OpenFolderValidationError(
      "directory does not exist on local host",
      404,
      "not_found",
    );
  }
  if (!stat.isDirectory()) {
    throw new OpenFolderValidationError(
      "target path is not a directory",
      400,
      "invalid_path",
    );
  }
  let realDir: string;
  try {
    realDir = fs.realpathSync(candidate);
  } catch {
    realDir = path.resolve(candidate);
  }
  if (isBroadRootDirectory(realDir)) {
    throw new OpenFolderValidationError(
      "refusing to open broad filesystem root",
      403,
      "forbidden_path",
    );
  }
  return realDir;
}
