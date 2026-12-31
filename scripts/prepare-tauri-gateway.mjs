import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { buildMobileNoiseSidecar } from "./build-mobile-noise.mjs";
import { validateMobileNoiseBundle } from "./validate-mobile-noise-bundle.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const resourceRoot = path.join(repoRoot, "src-tauri", "resources", "gateway");
const nodeModulesRoot = path.join(repoRoot, "node_modules");
const bundledModules = path.join(resourceRoot, "node_modules");

export const MAX_VERSION_LENGTH = 64;
export const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;

/**
 * Same grammar as the Gateway health version. Rejects blank, oversized and
 * printable-but-unsafe values so a bad version cannot be stamped and later
 * rejected only after an installer has been built.
 */
export function normalizeBundleVersion(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_VERSION_LENGTH) return null;
  return VERSION_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * Fail the build before bundling when the two version sources disagree.
 * `package.json` feeds the Gateway health descriptor; `tauri.conf.json` feeds
 * the MSI/exe ProductVersion and FileVersion.
 */
export function assertVersionAgreement(packageVersion, tauriVersion) {
  const fromPackage = normalizeBundleVersion(packageVersion);
  if (!fromPackage) {
    throw new Error(
      `package.json version is not a valid product version: ${JSON.stringify(packageVersion)}`,
    );
  }
  const fromTauri = normalizeBundleVersion(tauriVersion);
  if (!fromTauri) {
    throw new Error(
      `src-tauri/tauri.conf.json version is not a valid product version: ${JSON.stringify(tauriVersion)}`,
    );
  }
  if (fromPackage !== fromTauri) {
    throw new Error(
      `version mismatch: package.json ${fromPackage} != src-tauri/tauri.conf.json ${fromTauri}. ` +
        "Bump both before building.",
    );
  }
  return fromPackage;
}

function npmProductionPaths() {
  const npmCli =
    process.env.npm_execpath ??
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  return execFileSync(
    process.execPath,
    [npmCli, "ls", "--omit=dev", "--all", "--parseable"],
    { cwd: repoRoot, encoding: "utf8" },
  )
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => path.resolve(entry))
    .filter((entry) => entry !== repoRoot && entry.startsWith(`${nodeModulesRoot}${path.sep}`));
}

export function detectHostLibc(platform = process.platform, report) {
  if (platform !== "linux") return null;
  try {
    const info = report === undefined ? process.report?.getReport?.() : report;
    if (!info?.header) return null;
    const glibc = info.header.glibcVersionRuntime;
    return typeof glibc === "string" && glibc.trim() ? "glibc" : "musl";
  } catch {
    return null;
  }
}

export function shouldBundleProductionPackage(pkgJson, options = {}) {
  const platform = options.platform ?? process.platform;
  const libc = options.libc !== undefined ? options.libc : detectHostLibc(platform);
  if (!libc || !Array.isArray(pkgJson?.libc) || pkgJson.libc.length === 0) {
    return true;
  }
  const entries = pkgJson.libc.filter((value) => typeof value === "string");
  const blocked = entries.filter((value) => value.startsWith("!")).map((value) => value.slice(1));
  if (blocked.includes(libc)) return false;
  const allowed = entries.filter((value) => !value.startsWith("!"));
  return allowed.length === 0 || allowed.includes(libc);
}

function readPackageJson(directory) {
  try {
    return JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
  } catch {
    return null;
  }
}

function copyProductionDependencies() {
  const hostLibc = detectHostLibc();
  for (const source of npmProductionPaths()) {
    const relative = path.relative(nodeModulesRoot, source);
    if (!shouldBundleProductionPackage(readPackageJson(source), { libc: hostLibc })) {
      console.log(
        `[prepare-tauri-gateway] skipping incompatible libc package ${relative} (host=${hostLibc})`,
      );
      continue;
    }
    const destination = path.join(bundledModules, relative);
    copyDirectory(source, destination);
  }
}

const SKIPPED_BUNDLE_EXTENSIONS = new Set([".pdb", ".map"]);

export function shouldSkipBundledFile(fileName) {
  const ext = path.extname(String(fileName ?? "")).toLowerCase();
  return SKIPPED_BUNDLE_EXTENSIONS.has(ext);
}

function copyDirectory(source, destination) {
  if (!fs.existsSync(source)) {
    throw new Error(`Build output is missing: ${source}`);
  }
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) {
      copyDirectory(from, to);
    } else if (entry.isFile()) {
      if (shouldSkipBundledFile(entry.name)) continue;
      fs.copyFileSync(from, to);
    }
  }
}

function removeDirectory(directory) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      removeDirectory(full);
    } else {
      fs.unlinkSync(full);
    }
  }
  fs.rmdirSync(directory);
}

export function cleanStaleTargetGatewayDirs(
  rootDir = repoRoot,
  envObj = process.env,
) {
  const targetRoot = envObj.CARGO_TARGET_DIR
    ? path.resolve(rootDir, envObj.CARGO_TARGET_DIR)
    : path.join(rootDir, "src-tauri", "target");
  if (!fs.existsSync(targetRoot)) return [];
  const candidates = new Set([
    path.join(targetRoot, "release", "gateway"),
    path.join(targetRoot, "debug", "gateway"),
  ]);
  for (const entry of fs.readdirSync(targetRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name === "release" || entry.name === "debug") continue;
    const tripleDir = path.join(targetRoot, entry.name);
    candidates.add(path.join(tripleDir, "release", "gateway"));
    candidates.add(path.join(tripleDir, "debug", "gateway"));
  }
  const removed = [];
  for (const gatewayDir of candidates) {
    if (!fs.existsSync(gatewayDir)) continue;
    removeDirectory(gatewayDir);
    removed.push(gatewayDir);
  }
  return removed;
}

function prepareTauriGateway() {
  fs.mkdirSync(path.join(resourceRoot, "runtime"), { recursive: true });
  fs.mkdirSync(path.join(resourceRoot, "server"), { recursive: true });
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
  );
  const tauriConfig = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "src-tauri", "tauri.conf.json"), "utf8"),
  );
  const version = assertVersionAgreement(packageJson.version, tauriConfig.version);
  // The Gateway health endpoint reads this descriptor at runtime; the packaged
  // resource tree has no repository package.json.
  fs.writeFileSync(
    path.join(resourceRoot, "version.json"),
    `${JSON.stringify({ version })}\n`,
  );
  fs.copyFileSync(
    process.execPath,
    path.join(resourceRoot, "runtime", process.platform === "win32" ? "node.exe" : "node"),
  );
  // Replace, never overlay: a previous build's hashed assets would otherwise
  // survive here and ship inside the installer.
  removeDirectory(path.join(resourceRoot, "server", "dist"));
  removeDirectory(path.join(resourceRoot, "web"));
  removeDirectory(path.join(resourceRoot, "bin"));
  removeDirectory(bundledModules);
  cleanStaleTargetGatewayDirs(repoRoot, process.env);
  copyDirectory(path.join(repoRoot, "server", "dist"), path.join(resourceRoot, "server", "dist"));
  fs.copyFileSync(
    path.join(repoRoot, "server", "src", "windowsPinnedImageReader.cs"),
    path.join(resourceRoot, "server", "dist", "windowsPinnedImageReader.cs"),
  );
  copyDirectory(path.join(repoRoot, "web", "dist"), path.join(resourceRoot, "web"));
  copyProductionDependencies();
  const noiseRoot = path.join(resourceRoot, "bin");
  buildMobileNoiseSidecar({ outputDir: noiseRoot });
  validateMobileNoiseBundle({ root: noiseRoot });
  console.log(`Prepared Tauri Gateway resources at ${resourceRoot}`);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    prepareTauriGateway();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
