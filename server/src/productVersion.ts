import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonStripBom } from "./jsonBom.js";

const MAX_VERSION_LENGTH = 64;
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;
const FALLBACK_VERSION = "unknown";

/**
 * Normalize a candidate product version. Only short, printable version-like
 * strings are accepted so a stray environment value or file cannot inject
 * arbitrary text into the health response.
 */
export function normalizeProductVersion(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_VERSION_LENGTH) return null;
  return VERSION_PATTERN.test(trimmed) ? trimmed : null;
}

/** Read `version` from a JSON descriptor such as package.json or version.json. */
export function readProductVersionFile(filePath: string): string | null {
  try {
    const parsed = parseJsonStripBom<{
      version?: unknown;
    }>(fs.readFileSync(filePath, "utf8"));
    return normalizeProductVersion(parsed?.version);
  } catch {
    return null;
  }
}

function candidateRoots(): string[] {
  const roots: string[] = [];
  try {
    // server/src under tsx, server/dist under tsc; both are two levels below
    // the repository or packaged Gateway root.
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    roots.push(path.resolve(moduleDir, "..", ".."));
  } catch {
    // import.meta.url is always available in ESM, but keep resolution total.
  }
  roots.push(path.resolve(process.cwd()));
  return [...new Set(roots)];
}

/**
 * Product version reported by /api/health.
 *
 * Precedence:
 * 1. `CODEX_HUB_VERSION` set by the process supervisor (deployment controlled).
 * 2. `version.json` stamped into the packaged Gateway resource root.
 * 3. Repository `package.json` for development and `npm start`.
 *
 * This never reads request headers, cookies or user-supplied paths.
 */
export function productVersion(): string {
  const explicit = normalizeProductVersion(process.env.CODEX_HUB_VERSION);
  if (explicit) return explicit;
  for (const root of candidateRoots()) {
    const bundled = readProductVersionFile(path.join(root, "version.json"));
    if (bundled) return bundled;
    const repository = readProductVersionFile(path.join(root, "package.json"));
    if (repository) return repository;
  }
  return FALLBACK_VERSION;
}
