#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MANIFEST_SCHEMA_VERSION = "sovrel-mobile-release-v1";
const ARTIFACT_RULES = [
  { suffix: ".apk", platform: "android", format: "apk" },
  { suffix: ".aab", platform: "android", format: "aab" },
  { suffix: ".ipa", platform: "ios", format: "ipa" },
  { suffix: ".zip", platform: "ios", format: "simulator-zip" },
];
const SIGNATURE_STATES = new Set([
  "verified",
  "ephemeral-test-only",
  "unsigned-simulator",
]);
const PRINTABLE_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._+ -]{0,199}$/;

export function classifyMobileArtifact(fileName) {
  if (!PRINTABLE_FILENAME.test(fileName) || fileName.includes("..")) {
    throw new Error(`Unsafe artifact filename: ${fileName}`);
  }
  const lower = fileName.toLowerCase();
  const rule = ARTIFACT_RULES.find((entry) => lower.endsWith(entry.suffix));
  if (!rule) return null;
  return { fileName, ...rule };
}

export function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function buildMobileManifest({
  artifactDir,
  metadataDir,
  version,
  buildNumber,
  channel,
  sourceCommit,
  generatedAt = new Date().toISOString(),
  dryRun = false,
}) {
  const metadataByFile = new Map();
  for (const name of fs.readdirSync(metadataDir).sort()) {
    if (!name.endsWith(".json")) continue;
    const record = readJson(path.join(metadataDir, name));
    if (!record || typeof record.fileName !== "string") {
      throw new Error(`Invalid signing metadata: ${name}`);
    }
    if (metadataByFile.has(record.fileName)) {
      throw new Error(`Duplicate signing metadata for ${record.fileName}`);
    }
    if (!SIGNATURE_STATES.has(record.signatureStatus)) {
      throw new Error(`Invalid signatureStatus for ${record.fileName}`);
    }
    metadataByFile.set(record.fileName, record);
  }

  const artifacts = [];
  for (const name of fs.readdirSync(artifactDir).sort()) {
    const classified = classifyMobileArtifact(name);
    if (!classified) continue;
    const metadata = metadataByFile.get(name);
    if (!metadata) throw new Error(`Missing signing metadata for ${name}`);
    if (metadata.platform !== classified.platform || metadata.format !== classified.format) {
      throw new Error(`Signing metadata does not match artifact ${name}`);
    }
    const fullPath = path.join(artifactDir, name);
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) throw new Error(`Artifact is not a regular file: ${name}`);
    artifacts.push({
      ...classified,
      distributionChannel: String(metadata.distributionChannel || "direct"),
      signatureStatus: metadata.signatureStatus,
      certificateSha256: metadata.certificateSha256 ?? null,
      sizeBytes: stat.size,
      sha256: sha256File(fullPath),
    });
  }
  if (artifacts.length === 0) throw new Error("No mobile release artifacts were found");
  artifacts.sort((a, b) => (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0));

  const manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    product: "Sovrel Mobile",
    appVersion: version,
    buildNumber: Number(buildNumber),
    channel,
    sourceCommit: String(sourceCommit || ""),
    generatedAt: new Date(generatedAt).toISOString(),
    dryRun: Boolean(dryRun),
    artifacts,
  };
  const checksums = artifacts.map((entry) => `${entry.sha256}  ${entry.fileName}`).join("\n") + "\n";
  return { manifest, checksums };
}

export function verifyFileAgainstManifest(manifest, filePath, expectedFileName = path.basename(filePath)) {
  const entry = manifest.artifacts.find((artifact) => artifact.fileName === expectedFileName);
  if (!entry) throw new Error(`Artifact not present in manifest: ${expectedFileName}`);
  const actual = sha256File(filePath);
  if (actual !== entry.sha256) {
    throw new Error(`SHA-256 mismatch for ${expectedFileName}`);
  }
  return entry;
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!flag?.startsWith("--") || value === undefined) throw new Error(`Invalid argument near ${flag}`);
    result[flag.slice(2)] = value;
  }
  return result;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  for (const required of ["input-dir", "metadata-dir", "output-dir", "version", "build-number", "channel"]) {
    if (!args[required]) throw new Error(`--${required} is required`);
  }
  const { manifest, checksums } = buildMobileManifest({
    artifactDir: path.resolve(args["input-dir"]),
    metadataDir: path.resolve(args["metadata-dir"]),
    version: args.version,
    buildNumber: args["build-number"],
    channel: args.channel,
    sourceCommit: args.commit ?? process.env.GITHUB_SHA ?? "",
    generatedAt: args["generated-at"] ?? new Date().toISOString(),
    dryRun: String(args["dry-run"] ?? "false") === "true",
  });
  const outputDir = path.resolve(args["output-dir"]);
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(path.join(outputDir, "mobile-release-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(outputDir, "SHA256SUMS.txt"), checksums);
  process.stdout.write(`${path.join(outputDir, "mobile-release-manifest.json")}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
