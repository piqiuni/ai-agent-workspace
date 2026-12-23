import {
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { lstatSync } from "node:fs";
import path from "node:path";

const SUPPORTED_PLATFORMS = new Set([
  "win32-x64",
  "win32-arm64",
  "darwin-x64",
  "darwin-arm64",
  "linux-x64",
  "linux-arm64",
]);
const TARGET_PATTERNS: Readonly<Record<string, RegExp>> = Object.freeze({
  "win32-x64": /^x86_64-[A-Za-z0-9_]+-windows-[A-Za-z0-9_]+$/u,
  "win32-arm64": /^aarch64-[A-Za-z0-9_]+-windows-[A-Za-z0-9_]+$/u,
  "darwin-x64": /^x86_64-apple-darwin$/u,
  "darwin-arm64": /^aarch64-apple-darwin$/u,
  "linux-x64": /^x86_64-[A-Za-z0-9_]+-linux-[A-Za-z0-9_]+$/u,
  "linux-arm64": /^aarch64-[A-Za-z0-9_]+-linux-[A-Za-z0-9_]+$/u,
});
const DEFAULT_SMOKE_TIMEOUT_MS = 3_000;
const DEFAULT_MAX_SMOKE_OUTPUT_BYTES = 4_096;
const P2P_PROBE_REQUEST = Object.freeze({
  id: 2,
  op: "begin",
  gatewayPrivateKey: "01".repeat(32),
  binding: {
    gatewayId: "gw:v1:11111111-1111-4111-8111-111111111111",
    deviceId: "dev:v1:22222222-2222-4222-8222-222222222222",
    gatewayKeyEpoch: 1,
    deviceKeyEpoch: 1,
    capabilitySetDigest: "11".repeat(32),
    route: {
      kind: "p2p",
      p2pBindingDigest: "22".repeat(32),
    },
    bootstrapDigest: "33".repeat(32),
    connectionNonce: "44".repeat(32),
  },
});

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
    return validateMobileNoiseExecutable(resolved, platform)
      ? { path: resolved, source: "environment" }
      : { path: null, source: null };
  }
  const platformKey = `${platform}-${arch}`;
  if (!SUPPORTED_PLATFORMS.has(platformKey)) return { path: null, source: null };
  const executable = platform === "win32" ? "noise_gateway.exe" : "noise_gateway";
  const bundled = path.join(cwd, "bin", platformKey, executable);
  if (validateMobileNoiseExecutable(bundled, platform)) {
    return { path: bundled, source: "bundle" };
  }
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
    if (validateMobileNoiseExecutable(development, platform)) {
      return { path: development, source: "development" };
    }
  }
  return { path: null, source: null };
}

export function validateMobileNoiseExecutable(
  executablePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    const info = lstatSync(executablePath);
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0) return false;
    if (platform === "win32") {
      return path.extname(executablePath).toLowerCase() === ".exe";
    }
    return (info.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function buildTargetMatchesPlatform(
  targetTriple: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): boolean {
  const pattern = TARGET_PATTERNS[`${platform}-${arch}`];
  return Boolean(pattern?.test(targetTriple));
}

export async function probeMobileNoiseBinary(
  executablePath: string,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly arch?: string;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
    readonly requireP2pBinding?: boolean;
    readonly spawnImpl?: typeof spawn;
  } = {},
): Promise<{ readonly buildTarget: string; readonly p2pBinding: boolean }> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SMOKE_TIMEOUT_MS;
  const maxOutputBytes =
    options.maxOutputBytes ?? DEFAULT_MAX_SMOKE_OUTPUT_BYTES;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    !Number.isSafeInteger(maxOutputBytes) ||
    maxOutputBytes < 128 ||
    maxOutputBytes > 64 * 1024
  ) {
    throw new RangeError("Mobile Noise smoke bounds are invalid");
  }
  if (!validateMobileNoiseExecutable(executablePath, platform)) {
    throw new Error("mobile_noise_sidecar_invalid");
  }
  const spawnImpl = options.spawnImpl ?? spawn;
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawnImpl(executablePath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
  } catch {
    throw new Error("mobile_noise_sidecar_spawn_failed");
  }
  return await new Promise((resolve, reject) => {
    let settled = false;
    let stdoutText = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const finish = (
      error?: Error,
      buildTarget?: string,
      p2pBinding = false,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ buildTarget: buildTarget!, p2pBinding });
    };
    const fail = (code: string): void => {
      if (settled) return;
      try {
        child.kill();
      } catch {
        /* process may already have exited */
      }
      finish(new Error(code));
    };
    const timer = setTimeout(
      () => fail("mobile_noise_sidecar_timeout"),
      timeoutMs,
    );
    timer.unref?.();
    child.on("error", () => fail("mobile_noise_sidecar_spawn_failed"));
    child.stdout.on("data", (chunk: Buffer | string) => {
      const bytes = Buffer.byteLength(chunk);
      stdoutBytes += bytes;
      if (stdoutBytes > maxOutputBytes) {
        fail("mobile_noise_sidecar_output_too_large");
        return;
      }
      stdoutText += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderrBytes += Buffer.byteLength(chunk);
      if (stderrBytes > maxOutputBytes) fail("mobile_noise_sidecar_output_too_large");
    });
    child.stdin.on("error", () => fail("mobile_noise_sidecar_spawn_failed"));
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(new Error("mobile_noise_sidecar_probe_failed"));
        return;
      }
      const lines = stdoutText
        .trim()
        .split(/\r?\n/u)
        .filter((line) => line.length > 0);
      try {
        const responses = lines.map(
          (line) =>
            JSON.parse(line) as {
              id?: unknown;
              ok?: unknown;
              result?: Record<string, unknown>;
              error?: unknown;
            },
        );
        const response = responses.find((item) => item.id === 1);
        if (
          !response ||
          response.ok !== true ||
          response.result?.pong !== true ||
          typeof response.result.buildTarget !== "string" ||
          !buildTargetMatchesPlatform(response.result.buildTarget, platform, arch)
        ) {
          finish(new Error("mobile_noise_sidecar_probe_invalid"));
          return;
        }
        let p2pBinding = false;
        if (options.requireP2pBinding) {
          const begin = responses.find((item) => item.id === 2);
          if (
            !begin ||
            begin.ok !== true ||
            typeof begin.result?.handleId !== "string" ||
            begin.result.handleId.length === 0
          ) {
            finish(new Error("mobile_noise_sidecar_p2p_unsupported"));
            return;
          }
          p2pBinding = true;
        }
        finish(undefined, response.result.buildTarget, p2pBinding);
      } catch {
        finish(new Error("mobile_noise_sidecar_probe_invalid"));
      }
    });
    child.stdin.end(
      options.requireP2pBinding
        ? `{"id":1,"op":"ping"}\n${JSON.stringify(P2P_PROBE_REQUEST)}\n`
        : '{"id":1,"op":"ping"}\n',
    );
  });
}
