#!/usr/bin/env node
// Deterministic cross-platform release manifest & SHA-256 checksum generator (WP13.1/13.5).
// Produces SHA256SUMS.txt and release-manifest.json compatible with
// web/src/lib/pwaUpdate.ts verifyReleaseManifest (read-only verification contract).
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const RELEASE_MANIFEST_SCHEMA_VERSION = 1;
export const DEFAULT_REPO = "piqiuni/ai-agent-workspace";
export const DEFAULT_CHANNEL = "stable";
export const MAX_ROLLBACK_GUIDE_CHARS = 500;
export const DEFAULT_ROLLBACK_GUIDE =
  "Back up local data (%LOCALAPPDATA%\\com.piqiuni.aiagentworkspace on Windows) before downgrading, verify SHA-256, and reinstall the previous release. See docs/RELEASE-AND-ROLLBACK.md.";

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const SAFE_CHANNEL_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const SAFE_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+ -]{0,200}$/;
const IGNORED_FILES = new Set(["release-manifest.json", "sha256sums.txt"]);

const ARTIFACT_RULES = [
  { suffix: ".app.tar.gz", os: "macos", format: "app-tar-gz" },
  { suffix: ".msi", os: "windows", format: "msi" },
  { suffix: ".exe", os: "windows", format: "nsis" },
  { suffix: ".dmg", os: "macos", format: "dmg" },
  { suffix: ".pkg", os: "macos", format: "pkg" },
  { suffix: ".appimage", os: "linux", format: "appimage" },
  { suffix: ".deb", os: "linux", format: "deb" },
  { suffix: ".rpm", os: "linux", format: "rpm" },
];

const VALUE_FLAGS = {
  "--input-dir": "inputDir",
  "--output-dir": "outputDir",
  "--version": "version",
  "--channel": "channel",
  "--repo": "repo",
  "--download-base-url": "downloadBaseUrl",
  "--notes-url": "notesUrl",
  "--published-at": "publishedAt",
  "--rollback-guide": "rollbackGuide",
};

const codePointCompare = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

export const isValidSemver = (value) => typeof value === "string" && SEMVER_RE.test(value.trim());
export const isValidChannel = (value) => typeof value === "string" && SAFE_CHANNEL_RE.test(value.trim());

export function isSafeHttpsUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "https:" && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function sanitizeErrorMessage(message) {
  return String(message ?? "unknown error")
    .replace(/[A-Za-z]:\\[^\s"',;)]+/g, "<redacted-path>")
    .replace(/(?:^|[\s'"])\/(?:home|Users|tmp|var|private|mnt|opt|root)\/[^\s"',;)]+/g, " <redacted-path>")
    .trim();
}

function detectArch(fileName, hint = "") {
  const combined = `${fileName} ${hint}`.toLowerCase();
  if (/(?:^|[^a-z0-9])universal(?:[^a-z0-9]|$)/.test(combined)) return "universal";
  if (/(?:^|[^a-z0-9])(?:aarch64|arm64)(?:[^a-z0-9]|$)/.test(combined)) return "aarch64";
  if (/(?:^|[^a-z0-9])(?:x86_64|x86-64|amd64|x64)(?:[^a-z0-9]|$)/.test(combined)) return "x86_64";
  if (/(?:^|[^a-z0-9])(?:i686|x86|win32)(?:[^a-z0-9]|$)/.test(combined)) return "x86";
  return "unknown";
}

export function classifyArtifact(fileName, relativeHint = "") {
  const lower = fileName.toLowerCase();
  if (IGNORED_FILES.has(lower) || fileName.startsWith(".")) return null;
  const matched = ARTIFACT_RULES.find((rule) => lower.endsWith(rule.suffix));
  if (!matched) return null;
  if (!SAFE_FILENAME_RE.test(fileName) || fileName.includes("..")) {
    throw new Error(`unsafe artifact filename: ${fileName}`);
  }
  const arch = detectArch(fileName, relativeHint);
  return { fileName, os: matched.os, arch, platform: `${matched.os}-${arch}`, format: matched.format };
}

async function computeFileSha256(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

function parseBooleanFlag(value, flagName) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  throw new Error(`${flagName} must be true or false`);
}

function parseSignedPlatforms(raw) {
  const tokens = String(raw ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  for (const token of tokens) {
    if (!SAFE_CHANNEL_RE.test(token)) throw new Error(`invalid signed platform token: ${token}`);
  }
  return new Set(tokens);
}

export function parseCliArgs(argv) {
  const options = {
    inputDir: null,
    outputDir: null,
    version: null,
    channel: DEFAULT_CHANNEL,
    repo: DEFAULT_REPO,
    downloadBaseUrl: null,
    notesUrl: null,
    publishedAt: null,
    rollbackGuide: DEFAULT_ROLLBACK_GUIDE,
    signed: false,
    signedPlatforms: null,
    dryRun: false,
    json: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const take = () => {
      if (index + 1 >= argv.length || argv[index + 1] === "") throw new Error(`${arg} requires a value`);
      index += 1;
      return argv[index];
    };

    if (Object.hasOwn(VALUE_FLAGS, arg)) {
      options[VALUE_FLAGS[arg]] = take();
    } else if (arg === "--signed") {
      options.signed = parseBooleanFlag(take(), "--signed");
    } else if (arg === "--signed-platforms") {
      options.signedPlatforms = parseSignedPlatforms(take());
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--json") {
      options.json = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function validateAndNormalizeOptions(raw) {
  if (!raw || typeof raw !== "object") throw new Error("options must be an object");
  const inputDir = typeof raw.inputDir === "string" ? raw.inputDir.trim() : "";
  if (!inputDir) throw new Error("--input-dir is required");

  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  if (!isValidSemver(version)) {
    throw new Error("invalid --version: must be strict SemVer without leading 'v' (e.g. 0.1.30)");
  }
  const channel = typeof raw.channel === "string" ? raw.channel.trim() : DEFAULT_CHANNEL;
  if (!isValidChannel(channel)) {
    throw new Error("invalid --channel: allowed characters are [a-z0-9._-], max 32 chars");
  }
  const repo = typeof raw.repo === "string" && raw.repo.trim() ? raw.repo.trim() : DEFAULT_REPO;
  if (!SAFE_REPO_RE.test(repo)) throw new Error("invalid --repo: expected owner/name format");

  const downloadBaseUrl = (raw.downloadBaseUrl ?? `https://github.com/${repo}/releases/download/v${version}`)
    .trim()
    .replace(/\/+$/, "");
  if (!isSafeHttpsUrl(downloadBaseUrl)) {
    throw new Error("invalid --download-base-url: must be a safe https:// URL without credentials");
  }

  const notesUrl = (raw.notesUrl ?? `https://github.com/${repo}/releases/tag/v${version}`).trim();
  if (!isSafeHttpsUrl(notesUrl)) {
    throw new Error("invalid --notes-url: must be a safe https:// URL without credentials");
  }

  const publishedAtRaw = raw.publishedAt ?? new Date().toISOString();
  const parsedTime = Date.parse(publishedAtRaw);
  if (typeof publishedAtRaw !== "string" || Number.isNaN(parsedTime)) {
    throw new Error("invalid --published-at: must be a valid ISO-8601 timestamp");
  }

  let signedPlatforms = null;
  if (raw.signedPlatforms instanceof Set) signedPlatforms = raw.signedPlatforms;
  else if (Array.isArray(raw.signedPlatforms)) signedPlatforms = parseSignedPlatforms(raw.signedPlatforms.join(","));
  else if (typeof raw.signedPlatforms === "string") signedPlatforms = parseSignedPlatforms(raw.signedPlatforms);

  return {
    inputDir,
    outputDir: raw.outputDir ? String(raw.outputDir).trim() : null,
    version,
    channel,
    repo,
    downloadBaseUrl,
    notesUrl,
    publishedAt: new Date(parsedTime).toISOString(),
    rollbackGuide: String(raw.rollbackGuide ?? DEFAULT_ROLLBACK_GUIDE).trim().slice(0, MAX_ROLLBACK_GUIDE_CHARS),
    signed: Boolean(raw.signed),
    signedPlatforms,
    dryRun: Boolean(raw.dryRun),
    json: Boolean(raw.json),
  };
}

function collectCandidateFiles(inputDir) {
  let rootReal;
  try {
    rootReal = realpathSync(inputDir);
  } catch {
    throw new Error("input directory does not exist or is unreadable");
  }
  if (!statSync(rootReal).isDirectory()) throw new Error("input path must be a directory");

  const rootPrefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  const found = [];
  const seenFileNames = new Set();

  function walk(currentDir, relativeDir) {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      codePointCompare(a.name, b.name),
    );
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (lstatSync(fullPath).isSymbolicLink()) {
        let resolved;
        try {
          resolved = realpathSync(fullPath);
        } catch {
          throw new Error(`refusing broken or external symlink: ${entry.name}`);
        }
        if (resolved !== rootReal && !resolved.startsWith(rootPrefix)) {
          throw new Error(`refusing symlink outside input directory: ${entry.name}`);
        }
      }

      const statInfo = statSync(fullPath);
      if (statInfo.isDirectory()) {
        walk(fullPath, relativeDir ? `${relativeDir}/${entry.name}` : entry.name);
        continue;
      }
      if (!statInfo.isFile()) continue;

      const meta = classifyArtifact(entry.name, relativeDir);
      if (!meta) continue;
      if (seenFileNames.has(meta.fileName)) {
        throw new Error(`duplicate artifact filename detected: ${meta.fileName}`);
      }
      seenFileNames.add(meta.fileName);
      found.push({ fullPath, sizeBytes: statInfo.size, ...meta });
    }
  }

  walk(rootReal, "");
  return found;
}

function isArtifactSigned(artifact, options) {
  if (options.signedPlatforms && options.signedPlatforms.size > 0) {
    return options.signedPlatforms.has(artifact.os) || options.signedPlatforms.has(artifact.platform);
  }
  return options.signed;
}

export async function generateReleaseManifest(rawOptions) {
  const options = validateAndNormalizeOptions(rawOptions);
  const files = collectCandidateFiles(options.inputDir);
  if (files.length === 0) throw new Error("no supported release artifacts found in input directory");

  const computed = [];
  for (const file of files) {
    computed.push({
      fileName: file.fileName,
      platform: file.platform,
      os: file.os,
      arch: file.arch,
      format: file.format,
      url: `${options.downloadBaseUrl}/${encodeURIComponent(file.fileName)}`,
      sha256: await computeFileSha256(file.fullPath),
      sizeBytes: file.sizeBytes,
      signed: isArtifactSigned(file, options),
    });
  }

  const artifacts = computed.sort(
    (left, right) =>
      codePointCompare(left.platform, right.platform) ||
      codePointCompare(left.format, right.format) ||
      codePointCompare(left.fileName, right.fileName),
  );

  const checksumLines = [...artifacts]
    .sort((left, right) => codePointCompare(left.fileName, right.fileName))
    .map((entry) => `${entry.sha256}  ${entry.fileName}`);
  const sha256SumsText = `${checksumLines.join("\n")}\n`;
  const manifestSha256 = createHash("sha256").update(sha256SumsText, "utf8").digest("hex");

  const allSigned = artifacts.every((entry) => entry.signed);
  const anySigned = artifacts.some((entry) => entry.signed);
  const signatureStatus = allSigned ? "verified" : anySigned ? "unverified" : "unsigned";

  const manifest = {
    schemaVersion: RELEASE_MANIFEST_SCHEMA_VERSION,
    version: options.version,
    channel: options.channel,
    publishedAt: options.publishedAt,
    signed: allSigned,
    signatureStatus,
    sha256: manifestSha256,
    notesUrl: options.notesUrl,
    releaseNotesUrl: options.notesUrl,
    rollbackGuide: options.rollbackGuide,
    artifacts,
  };

  const manifestJsonText = `${JSON.stringify(manifest, null, 2)}\n`;
  let wroteFiles = false;
  if (!options.dryRun && options.outputDir) {
    mkdirSync(options.outputDir, { recursive: true });
    writeFileSync(path.join(options.outputDir, "SHA256SUMS.txt"), sha256SumsText, "utf8");
    writeFileSync(path.join(options.outputDir, "release-manifest.json"), manifestJsonText, "utf8");
    wroteFiles = true;
  }

  return { manifest, manifestJsonText, sha256SumsText, wroteFiles };
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (!parsed.outputDir && !parsed.dryRun) parsed.outputDir = parsed.inputDir;
  const result = await generateReleaseManifest(parsed);
  if (parsed.json) {
    process.stdout.write(result.manifestJsonText);
    return;
  }
  const mode = parsed.dryRun ? "dry-run" : "written";
  process.stdout.write(
    `release-manifest: version=${result.manifest.version} channel=${result.manifest.channel} ` +
      `artifacts=${result.manifest.artifacts.length} signed=${result.manifest.signed} ` +
      `signatureStatus=${result.manifest.signatureStatus} sha256=${result.manifest.sha256} (${mode})\n`,
  );
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`release-manifest error: ${sanitizeErrorMessage(error?.message)}\n`);
    process.exitCode = 1;
  });
}
