#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageRoot = path.join(repoRoot, "packages", "mobile-e2ee");

export const MOBILE_NOISE_MANIFEST_VERSION = 1;

export function mobileNoisePlatform(platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  if (!["win32-x64", "win32-arm64", "darwin-x64", "darwin-arm64", "linux-x64", "linux-arm64"].includes(key)) {
    throw new Error(`Unsupported mobile Noise sidecar platform: ${key}`);
  }
  return key;
}

export function mobileNoiseExecutableName(platform = process.platform) {
  return platform === "win32" ? "noise_gateway.exe" : "noise_gateway";
}

const TARGET_PATTERNS = Object.freeze({
  "win32-x64": /^x86_64-[A-Za-z0-9_]+-windows-[A-Za-z0-9_]+$/u,
  "win32-arm64": /^aarch64-[A-Za-z0-9_]+-windows-[A-Za-z0-9_]+$/u,
  "darwin-x64": /^x86_64-apple-darwin$/u,
  "darwin-arm64": /^aarch64-apple-darwin$/u,
  "linux-x64": /^x86_64-[A-Za-z0-9_]+-linux-[A-Za-z0-9_]+$/u,
  "linux-arm64": /^aarch64-[A-Za-z0-9_]+-linux-[A-Za-z0-9_]+$/u,
});

export function assertTargetTripleMatchesPlatform(targetTriple, platformKey) {
  const pattern = TARGET_PATTERNS[platformKey];
  if (!pattern || !pattern.test(targetTriple)) {
    throw new Error(
      `Noise sidecar target ${JSON.stringify(targetTriple)} does not match ${platformKey}`,
    );
  }
}

function hostTriple() {
  const output = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
  const match = /^host:\s*(\S+)$/mu.exec(output);
  if (!match) throw new Error("rustc did not report a host target triple");
  return match[1];
}

function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export function verifySidecarSmoke(executable) {
  const result = spawnSync(executable, [], {
    input: '{"id":1,"op":"ping"}\n',
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 8_192,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`Noise sidecar smoke failed: ${result.error?.message ?? result.stderr}`);
  }
  const line = result.stdout.trim().split(/\r?\n/u).at(-1) ?? "";
  const response = JSON.parse(line);
  if (
    response.id !== 1 ||
    response.ok !== true ||
    response.result?.pong !== true ||
    typeof response.result?.buildTarget !== "string" ||
    !response.result.buildTarget
  ) {
    throw new Error("Noise sidecar smoke returned an invalid pong response");
  }
  return response.result.buildTarget;
}

export function buildMobileNoiseSidecar(options = {}) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const platformKey = mobileNoisePlatform(platform, arch);
  const profile = options.profile ?? "release";
  if (profile !== "release" && profile !== "debug") {
    throw new Error("profile must be release or debug");
  }
  const targetTriple =
    options.targetTriple ??
    process.env.CARGO_BUILD_TARGET?.trim() ??
    hostTriple();
  assertTargetTripleMatchesPlatform(targetTriple, platformKey);
  const cargoArgs = [
    "build",
    "--locked",
    "--target",
    targetTriple,
    "--manifest-path",
    path.join(packageRoot, "Cargo.toml"),
    "--bin",
    "noise_gateway",
  ];
  if (profile === "release") cargoArgs.push("--release");
  const cargo = spawnSync("cargo", cargoArgs, {
    cwd: repoRoot,
    stdio: "inherit",
    windowsHide: true,
  });
  if (cargo.error || cargo.status !== 0) {
    throw new Error(`cargo build for noise_gateway failed: ${cargo.error?.message ?? cargo.status}`);
  }
  const targetRoot = process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(packageRoot, "target");
  const source = path.join(
    targetRoot,
    targetTriple,
    profile,
    mobileNoiseExecutableName(platform),
  );
  if (!fs.existsSync(source)) throw new Error(`Built Noise sidecar is missing: ${source}`);
  const outputRoot = path.resolve(
    options.outputDir ?? path.join(repoRoot, "artifacts", "mobile-noise"),
  );
  const binaryDirectory = path.join(outputRoot, platformKey);
  const destination = path.join(binaryDirectory, mobileNoiseExecutableName(platform));
  fs.mkdirSync(binaryDirectory, { recursive: true });
  fs.copyFileSync(source, destination);
  if (platform !== "win32") fs.chmodSync(destination, 0o755);
  const buildTarget = verifySidecarSmoke(destination);
  if (buildTarget !== targetTriple) {
    throw new Error(
      `Noise sidecar reported target ${buildTarget}, expected ${targetTriple}`,
    );
  }
  const manifest = {
    schemaVersion: MOBILE_NOISE_MANIFEST_VERSION,
    platform: platformKey,
    targetTriple,
    buildTarget,
    profile,
    binary: `${platformKey}/${mobileNoiseExecutableName(platform)}`,
    sha256: sha256(destination),
  };
  fs.writeFileSync(
    path.join(outputRoot, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return { ...manifest, outputRoot, binaryPath: destination };
}

function parseCli(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--output") options.outputDir = argv[++index];
    else if (arg === "--profile") options.profile = argv[++index];
    else if (arg === "--target") options.targetTriple = argv[++index];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const built = buildMobileNoiseSidecar(parseCli(process.argv.slice(2)));
    console.log(
      `[mobile-noise] built ${built.platform} ${built.targetTriple}: ${built.binaryPath} sha256=${built.sha256}`,
    );
  } catch (error) {
    console.error(`[mobile-noise] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
