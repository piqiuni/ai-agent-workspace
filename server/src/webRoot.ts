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

/**
 * Resolve the browser bundle without depending on the launch directory.
 *
 * Source builds place Vite output under `web/dist`; packaged Gateway resources
 * copy that output to a sibling `web` directory. Check the source build first so
 * a repository checkout never serves its unbuilt `web/index.html` source file.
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
  const candidates = [
    path.resolve(moduleDir, "../../web/dist"),
    path.resolve(moduleDir, "../../web"),
    legacy,
  ];

  return [...new Set(candidates)].find((candidate) => hasIndex(candidate, fileExists)) ?? legacy;
}
