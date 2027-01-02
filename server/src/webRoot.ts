import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ResolveWebRootOptions {
  override?: string;
  cwd?: string;
  moduleUrl?: string | URL;
  fileExists?: (candidate: string) => boolean;
}

function hasIndex(root: string, fileExists: (candidate: string) => boolean): boolean {
  return fileExists(path.join(root, "index.html"));
}

function isContained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative.length > 0
    && relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

/**
 * Resolve the browser bundle without depending on the launch directory.
 *
 * Source builds place Vite output under `web/dist`; packaged Gateway resources
 * stamp `version.json` and copy that output to a sibling `web` directory. The
 * installation marker prevents an unbuilt source checkout from serving its
 * Vite `web/index.html` source entrypoint.
 */
export function resolveWebRoot(options: ResolveWebRootOptions = {}): string {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const fileExists = options.fileExists ?? fs.existsSync;
  const override = options.override?.trim();

  if (override) {
    const resolved = path.resolve(cwd, override);
    if (!hasIndex(resolved, fileExists)) {
      throw new Error(
        `CODEX_HUB_WEB does not contain index.html: ${resolved}. ` +
          "Point it to a built web root or unset it to use the Gateway installation.",
      );
    }
    return resolved;
  }

  const modulePath = fileURLToPath(options.moduleUrl ?? import.meta.url);
  const moduleDir = path.dirname(modulePath);
  const legacy = path.resolve(cwd, "web/dist");
  const candidates = [path.resolve(moduleDir, "../../web/dist")];
  if (fileExists(path.resolve(moduleDir, "../../version.json"))) {
    candidates.push(path.resolve(moduleDir, "../../web"));
  }
  candidates.push(legacy);

  return [...new Set(candidates)].find((candidate) => hasIndex(candidate, fileExists)) ?? legacy;
}

/**
 * Resolve a request path to one real file below the configured web root.
 * Percent escapes and separators are decoded before containment checks so a
 * raw HTTP request cannot escape through traversal, backslashes, or a symlink.
 */
export function resolveContainedWebFile(
  root: string,
  requestPath: string,
  realpath: (candidate: string) => string = fs.realpathSync,
): string | null {
  if (!requestPath.startsWith("/") || requestPath.includes("\0") || requestPath.includes("\\")) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  const relative = decoded.replace(/^\/+/, "");
  const segments = relative.split("/");
  if (
    !relative ||
    segments.some((segment) =>
      !segment || segment === "." || segment === ".." || segment.startsWith("."))
  ) {
    return null;
  }

  const logicalRoot = path.resolve(root);
  const logicalFile = path.resolve(logicalRoot, relative);
  if (!isContained(logicalRoot, logicalFile)) return null;
  try {
    const realRoot = realpath(logicalRoot);
    const realFile = realpath(logicalFile);
    return isContained(realRoot, realFile) ? realFile : null;
  } catch {
    return null;
  }
}
