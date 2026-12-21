import { existsSync } from "node:fs";
import path from "node:path";

const SUPPORTED_PLATFORMS = new Set([
  "win32-x64",
  "win32-arm64",
  "darwin-x64",
  "darwin-arm64",
  "linux-x64",
  "linux-arm64",
]);

export interface MobileNoiseBinaryResolution {
  readonly path: string | null;
  readonly source: "environment" | "bundle" | "development" | null;
}

export function resolveMobileNoiseBinary(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
} = {}): MobileNoiseBinaryResolution {
  const env = options.env ?? process.env;
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const explicit = env.SOVREL_MOBILE_E2EE_BIN?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    return existsSync(resolved)
      ? { path: resolved, source: "environment" }
      : { path: null, source: null };
  }
  const platformKey = `${platform}-${arch}`;
  if (!SUPPORTED_PLATFORMS.has(platformKey)) return { path: null, source: null };
  const executable = platform === "win32" ? "noise_gateway.exe" : "noise_gateway";
  const bundled = path.join(cwd, "bin", platformKey, executable);
  if (existsSync(bundled)) return { path: bundled, source: "bundle" };
  if (env.CODEX_HUB_MANAGED === "1") return { path: null, source: null };
  for (const profile of ["release", "debug"]) {
    const development = path.join(
      cwd,
      "packages",
      "mobile-e2ee",
      "target",
      profile,
      executable,
    );
    if (existsSync(development)) return { path: development, source: "development" };
  }
  return { path: null, source: null };
}
