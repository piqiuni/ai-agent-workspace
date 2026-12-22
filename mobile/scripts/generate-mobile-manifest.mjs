#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CHANNEL_RE, MAX_BUILD_NUMBER, SEMVER_RE } from "./release-metadata.mjs";
import { loadReleaseLineage, validateReleaseLineage } from "./release-lineage.mjs";
import {
  buildCandidateRecord,
  buildExternalGates,
  buildRollbackPlan,
  renderRollbackMarkdown,
  ROLLBACK_PLAN_SCHEMA_VERSION,
} from "./release-records.mjs";
import {
  buildSigningMetadata,
  normalizeCertificateSha256,
} from "./write-signing-metadata.mjs";

export const MANIFEST_SCHEMA_VERSION = "sovrel-mobile-release-v2";

const SHA256_RE = /^[0-9a-f]{64}$/;
const SOURCE_COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const SAFE_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._+ -]{0,199}$/;
const PLATFORMS = new Set(["android", "ios"]);
const MANIFEST_KEYS = [
  "schemaVersion",
  "releaseId",
  "product",
  "appVersion",
  "buildNumber",
  "previousBuildNumber",
  "channel",
  "sourceCommit",
  "generatedAt",
  "dryRun",
  "candidateStatus",
  "lineageBaseline",
  "platforms",
  "signingLineage",
  "externalGates",
  "artifacts",
  "rollback",
];
const ARTIFACT_KEYS = [
  "fileName",
  "platform",
  "format",
  "distributionChannel",
  "signatureStatus",
  "certificateSha256",
  "sizeBytes",
  "sha256",
];
const LINEAGE_BASELINE_KEYS = [
  "schemaVersion",
  "lastReleasedVersion",
  "lastReleasedBuildNumber",
  "minimumCompatibleBuildNumber",
  "androidUploadCertificateSha256",
  "iosDistributionCertificateSha256",
  "lastDirectApk",
];

const ARTIFACT_SPECS = [
  {
    platform: "android",
    format: "apk",
    distributionChannel: "direct",
    suffix: "direct.apk",
    allowedStatuses: new Set(["verified", "unsigned-dry-run"]),
  },
  {
    platform: "android",
    format: "aab",
    distributionChannel: "google-play-upload",
    suffix: "play.aab",
    allowedStatuses: new Set(["verified", "unsigned-dry-run"]),
  },
  {
    platform: "ios",
    format: "ipa",
    distributionChannel: "app-store-connect",
    suffix: "app-store.ipa",
    allowedStatuses: new Set(["verified"]),
  },
  {
    platform: "ios",
    format: "simulator-zip",
    distributionChannel: "simulator",
    suffix: "ios-simulator.zip",
    allowedStatuses: new Set(["unsigned-simulator"]),
  },
];

export function classifyMobileArtifact(fileName) {
  if (typeof fileName !== "string" || !SAFE_FILENAME.test(fileName) || fileName.includes("..")) {
    throw new Error(`Unsafe artifact filename: ${fileName}`);
  }
  const lower = fileName.toLowerCase();
  const spec = ARTIFACT_SPECS.find((entry) => lower.endsWith(`_${entry.suffix}`));
  return spec
    ? {
        fileName,
        platform: spec.platform,
        format: spec.format,
        distributionChannel: spec.distributionChannel,
      }
    : null;
}

export function expectedArtifactName(spec, version, buildNumber) {
  return `Sovrel_${version}_${buildNumber}_${spec.suffix}`;
}

export function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function computeReleaseId({ appVersion, buildNumber, channel, sourceCommit, dryRun, artifacts }) {
  const seed = JSON.stringify({
    appVersion,
    buildNumber,
    channel,
    sourceCommit,
    dryRun,
    artifacts: artifacts.map(
      ({
        fileName,
        platform,
        format,
        distributionChannel,
        signatureStatus,
        certificateSha256,
        sizeBytes,
        sha256,
      }) => ({
        fileName,
        platform,
        format,
        distributionChannel,
        signatureStatus,
        certificateSha256,
        sizeBytes,
        sha256,
      }),
    ),
  });
  return createHash("sha256").update(seed).digest("hex");
}

function readJson(filePath, label) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

function validateVersion(version) {
  if (!SEMVER_RE.test(String(version ?? ""))) throw new Error("Manifest version is not valid SemVer");
  return String(version);
}

function validateBuildNumber(value, label, allowZero = false) {
  const raw = String(value ?? "").trim();
  const pattern = allowZero ? /^(0|[1-9]\d*)$/ : /^[1-9]\d*$/;
  if (!pattern.test(raw)) throw new Error(`${label} must be a decimal integer`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < (allowZero ? 0 : 1) || parsed > MAX_BUILD_NUMBER) {
    throw new Error(`${label} is out of range`);
  }
  return parsed;
}

function validateChannel(channel) {
  const normalized = String(channel ?? "");
  if (!CHANNEL_RE.test(normalized)) throw new Error("Manifest channel is invalid");
  return normalized;
}

function validateSourceCommit(commit) {
  const normalized = String(commit ?? "").trim().toLowerCase();
  if (!SOURCE_COMMIT_RE.test(normalized)) throw new Error("Manifest source commit is invalid");
  return normalized;
}

function validatePlatforms(platforms) {
  if (!Array.isArray(platforms) || platforms.length === 0) {
    throw new Error("At least one release platform is required");
  }
  const normalized = [...new Set(platforms.map((platform) => String(platform)))].sort();
  if (normalized.some((platform) => !PLATFORMS.has(platform))) {
    throw new Error("Unsupported release platform");
  }
  return normalized;
}

function specFor({ platform, format, distributionChannel }) {
  const spec = ARTIFACT_SPECS.find(
    (entry) =>
      entry.platform === platform &&
      entry.format === format &&
      entry.distributionChannel === distributionChannel,
  );
  if (!spec) throw new Error(`Unsupported artifact specification: ${platform}/${format}`);
  return spec;
}

function expectedSpecs({ dryRun, platforms }) {
  const specs = [
    specFor({ platform: "android", format: "apk", distributionChannel: "direct" }),
    specFor({ platform: "android", format: "aab", distributionChannel: "google-play-upload" }),
  ];
  if (dryRun) {
    if (platforms.includes("ios")) {
      specs.push(
        specFor({ platform: "ios", format: "simulator-zip", distributionChannel: "simulator" }),
      );
    }
    return specs;
  }
  if (!platforms.includes("android") || !platforms.includes("ios")) {
    throw new Error("A signed release manifest requires both Android and iOS artifacts");
  }
  specs.push(specFor({ platform: "ios", format: "ipa", distributionChannel: "app-store-connect" }));
  return specs;
}

function validateMetadataRecord(raw, label) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${label} must contain a signing metadata object`);
  }
  const normalized = buildSigningMetadata(raw);
  const rawKeys = Object.keys(raw).sort();
  const normalizedKeys = Object.keys(normalized).sort();
  if (JSON.stringify(rawKeys) !== JSON.stringify(normalizedKeys)) {
    throw new Error(`${label} contains unexpected or missing fields`);
  }
  return normalized;
}

function assertExactKeys(value, expectedKeys, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const actualKeys = Object.keys(value).sort();
  const wantedKeys = [...expectedKeys].sort();
  if (JSON.stringify(actualKeys) !== JSON.stringify(wantedKeys)) {
    throw new Error(`${label} contains unexpected or missing fields`);
  }
}

function lineageFromArtifacts(artifacts, dryRun) {
  const android = artifacts.filter((entry) => entry.platform === "android");
  const ios = artifacts.filter((entry) => entry.platform === "ios");
  if (dryRun) {
    return {
      android: {
        status: "unsigned",
        uploadCertificateSha256: null,
        distributionChannel: "direct",
      },
      ios: ios.length
        ? {
            status: "unsigned-simulator",
            distributionCertificateSha256: null,
            distributionChannel: "simulator",
          }
        : {
            status: "not-built",
            distributionCertificateSha256: null,
            distributionChannel: null,
          },
    };
  }
  const androidCertificates = [
    ...new Set(android.map((entry) => entry.certificateSha256).filter(Boolean)),
  ];
  if (androidCertificates.length !== 1) {
    throw new Error("Verified APK and AAB must share one upload certificate");
  }
  const iosCertificates = [...new Set(ios.map((entry) => entry.certificateSha256).filter(Boolean))];
  if (iosCertificates.length !== 1) {
    throw new Error("Verified IPA must declare exactly one distribution certificate");
  }
  return {
    android: {
      status: "verified",
      uploadCertificateSha256: androidCertificates[0],
      distributionChannel: "direct-and-google-play-upload",
    },
    ios: {
      status: "verified",
      distributionCertificateSha256: iosCertificates[0],
      distributionChannel: "app-store-connect",
    },
  };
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
  previousBuildNumber = 0,
  requiredPlatforms = ["android", "ios"],
  publishAndroidPlay = false,
  publishIosTestflight = false,
  lineageLedger,
}) {
  const normalizedVersion = validateVersion(version);
  const normalizedBuild = validateBuildNumber(buildNumber, "buildNumber");
  const normalizedPrevious = validateBuildNumber(
    previousBuildNumber,
    "previousBuildNumber",
    true,
  );
  if (!lineageLedger) throw new Error("A validated release lineage ledger is required");
  const baseline = validateReleaseLineage(lineageLedger);
  if (normalizedPrevious !== baseline.lastReleasedBuildNumber) {
    throw new Error("previousBuildNumber must match the durable release lineage baseline");
  }
  if (normalizedPrevious >= normalizedBuild) {
    throw new Error("previousBuildNumber must be lower than buildNumber");
  }
  const normalizedChannel = validateChannel(channel);
  const normalizedCommit = validateSourceCommit(sourceCommit);
  const platforms = validatePlatforms(requiredPlatforms);
  const isDryRun = Boolean(dryRun);
  if (isDryRun && (publishAndroidPlay || publishIosTestflight)) {
    throw new Error("Store upload cannot be requested for a dry-run manifest");
  }
  const generatedDate = new Date(generatedAt);
  if (!Number.isFinite(generatedDate.getTime())) throw new Error("generatedAt is invalid");

  const expectedByName = new Map();
  for (const spec of expectedSpecs({ dryRun: isDryRun, platforms })) {
    expectedByName.set(expectedArtifactName(spec, normalizedVersion, normalizedBuild), spec);
  }

  const metadataByFile = new Map();
  for (const entry of fs.readdirSync(metadataDir, { withFileTypes: true })) {
    const fullPath = path.join(metadataDir, entry.name);
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".json")) {
      throw new Error(`Unexpected signing metadata entry: ${entry.name}`);
    }
    const record = validateMetadataRecord(
      readJson(fullPath, `Signing metadata ${entry.name}`),
      `Signing metadata ${entry.name}`,
    );
    if (metadataByFile.has(record.fileName)) {
      throw new Error(`Duplicate signing metadata for ${record.fileName}`);
    }
    metadataByFile.set(record.fileName, record);
  }

  const artifactNames = [];
  for (const entry of fs.readdirSync(artifactDir, { withFileTypes: true })) {
    const fullPath = path.join(artifactDir, entry.name);
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new Error(`Unexpected artifact entry: ${entry.name}`);
    }
    artifactNames.push(entry.name);
  }
  artifactNames.sort();
  const expectedNames = [...expectedByName.keys()].sort();
  if (JSON.stringify(artifactNames) !== JSON.stringify(expectedNames)) {
    throw new Error("Artifact set does not match the release mode and naming convention");
  }
  const metadataNames = [...metadataByFile.keys()].sort();
  if (JSON.stringify(metadataNames) !== JSON.stringify(expectedNames)) {
    throw new Error("Signing metadata set does not match the staged artifacts");
  }

  const artifacts = [];
  for (const name of expectedNames) {
    const spec = expectedByName.get(name);
    const metadata = metadataByFile.get(name);
    if (metadata.signatureStatus !== (isDryRun ? "unsigned-dry-run" : "verified")) {
      if (!(spec.platform === "ios" && spec.format === "simulator-zip")) {
        throw new Error(`Signature status does not match release mode for ${name}`);
      }
    }
    if (
      metadata.platform !== spec.platform ||
      metadata.format !== spec.format ||
      metadata.distributionChannel !== spec.distributionChannel
    ) {
      throw new Error(`Signing metadata does not match artifact ${name}`);
    }
    if (!spec.allowedStatuses.has(metadata.signatureStatus)) {
      throw new Error(`Unsupported signature status for ${name}`);
    }
    const fullPath = path.join(artifactDir, name);
    const stat = fs.statSync(fullPath);
    artifacts.push({
      ...classifyMobileArtifact(name),
      signatureStatus: metadata.signatureStatus,
      certificateSha256: metadata.certificateSha256,
      sizeBytes: stat.size,
      sha256: sha256File(fullPath),
    });
  }
  artifacts.sort((left, right) =>
    left.fileName < right.fileName ? -1 : left.fileName > right.fileName ? 1 : 0,
  );

  const signingLineage = lineageFromArtifacts(artifacts, isDryRun);
  const releaseId = computeReleaseId({
    appVersion: normalizedVersion,
    buildNumber: normalizedBuild,
    channel: normalizedChannel,
    sourceCommit: normalizedCommit,
    dryRun: isDryRun,
    artifacts,
  });
  const candidateStatus = isDryRun ? "unsigned-test-candidate" : "signed-release-candidate";
  const externalGates = buildExternalGates({
    dryRun: isDryRun,
    platforms,
    publishAndroidPlay,
    publishIosTestflight,
  });
  const directApk = artifacts.find(
    (entry) => entry.platform === "android" && entry.format === "apk",
  );
  const lineageBaseline = {
    schemaVersion: baseline.schemaVersion,
    lastReleasedVersion: baseline.lastReleasedVersion,
    lastReleasedBuildNumber: baseline.lastReleasedBuildNumber,
    minimumCompatibleBuildNumber: baseline.minimumCompatibleBuildNumber,
    androidUploadCertificateSha256: baseline.androidUploadCertificateSha256,
    iosDistributionCertificateSha256: baseline.iosDistributionCertificateSha256,
    lastDirectApk: baseline.lastDirectApk,
  };
  const rollback = buildRollbackPlan({
    buildNumber: normalizedBuild,
    previousBuildNumber: normalizedPrevious,
    minimumCompatibleBuildNumber: baseline.minimumCompatibleBuildNumber,
    dryRun: isDryRun,
    lineage: signingLineage,
    lineageBaseline,
    directApk,
  });

  const manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    releaseId,
    product: "Sovrel Mobile",
    appVersion: normalizedVersion,
    buildNumber: normalizedBuild,
    previousBuildNumber: normalizedPrevious,
    channel: normalizedChannel,
    sourceCommit: normalizedCommit,
    generatedAt: generatedDate.toISOString(),
    dryRun: isDryRun,
    candidateStatus,
    lineageBaseline,
    platforms: [...new Set(artifacts.map((entry) => entry.platform))].sort(),
    signingLineage,
    externalGates,
    artifacts,
    rollback,
  };
  const candidateRecord = buildCandidateRecord({
    manifest,
    publishAndroidPlay,
    publishIosTestflight,
  });
  const checksums =
    artifacts.map((entry) => `${entry.sha256}  ${entry.fileName}`).join("\n") + "\n";
  const rollbackMarkdown = renderRollbackMarkdown({
    appVersion: normalizedVersion,
    buildNumber: normalizedBuild,
    channel: normalizedChannel,
    releaseId,
    rollback,
  });
  return { manifest, candidateRecord, rollback, rollbackMarkdown, checksums };
}

export function validateMobileManifest(manifest, options = {}) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("Manifest must be an object");
  }
  if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    throw new Error("Unsupported mobile manifest schemaVersion");
  }
  assertExactKeys(manifest, MANIFEST_KEYS, "Manifest");
  const version = validateVersion(manifest.appVersion);
  const buildNumber = validateBuildNumber(manifest.buildNumber, "buildNumber");
  const previous = validateBuildNumber(manifest.previousBuildNumber, "previousBuildNumber", true);
  if (previous >= buildNumber) throw new Error("Manifest build lineage is not increasing");
  if (
    !manifest.lineageBaseline ||
    manifest.lineageBaseline.lastReleasedBuildNumber !== previous ||
    manifest.lineageBaseline.minimumCompatibleBuildNumber > previous
  ) {
    throw new Error("Manifest lineage baseline is inconsistent");
  }
  assertExactKeys(manifest.lineageBaseline, LINEAGE_BASELINE_KEYS, "Manifest lineageBaseline");
  validateChannel(manifest.channel);
  validateSourceCommit(manifest.sourceCommit);
  if (!SHA256_RE.test(String(manifest.releaseId ?? ""))) throw new Error("Invalid releaseId");
  if (typeof manifest.dryRun !== "boolean") throw new Error("Manifest dryRun must be boolean");
  if (!Number.isFinite(new Date(manifest.generatedAt).getTime())) {
    throw new Error("Manifest generatedAt is invalid");
  }
  const expectedCandidateStatus = manifest.dryRun
    ? "unsigned-test-candidate"
    : "signed-release-candidate";
  if (manifest.candidateStatus !== expectedCandidateStatus) {
    throw new Error("Manifest candidateStatus does not match dryRun");
  }
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length === 0) {
    throw new Error("Manifest has no artifacts");
  }
  if (options.requireRelease && manifest.dryRun) {
    throw new Error("Dry-run manifest cannot be used for store upload");
  }
  if (!manifest.dryRun && (options.requireRelease ?? true)) {
    if (!manifest.platforms?.includes("android") || !manifest.platforms?.includes("ios")) {
      throw new Error("Signed release manifest must contain both platforms");
    }
  }

  const expected = new Map();
  for (const spec of expectedSpecs({
    dryRun: manifest.dryRun,
    platforms: validatePlatforms(manifest.platforms),
  })) {
    expected.set(expectedArtifactName(spec, version, buildNumber), spec);
  }
  if (manifest.artifacts.length !== expected.size) {
    throw new Error("Manifest artifact count does not match release mode");
  }
  const seen = new Set();
  for (const artifact of manifest.artifacts) {
    if (!artifact || typeof artifact !== "object" || seen.has(artifact.fileName)) {
      throw new Error("Manifest contains an invalid or duplicate artifact");
    }
    assertExactKeys(artifact, ARTIFACT_KEYS, `Manifest artifact ${artifact.fileName ?? "unknown"}`);
    seen.add(artifact.fileName);
    const spec = expected.get(artifact.fileName);
    if (!spec) throw new Error(`Unexpected manifest artifact: ${artifact.fileName}`);
    const normalized = buildSigningMetadata({
      fileName: artifact.fileName,
      platform: artifact.platform,
      format: artifact.format,
      distributionChannel: artifact.distributionChannel,
      signatureStatus: artifact.signatureStatus,
      certificateSha256: artifact.certificateSha256,
    });
    if (
      normalized.platform !== spec.platform ||
      normalized.format !== spec.format ||
      normalized.distributionChannel !== spec.distributionChannel ||
      normalized.certificateSha256 !== artifact.certificateSha256 ||
      !spec.allowedStatuses.has(normalized.signatureStatus)
    ) {
      throw new Error(`Manifest artifact metadata is inconsistent: ${artifact.fileName}`);
    }
    if (!SHA256_RE.test(String(artifact.sha256 ?? ""))) {
      throw new Error(`Manifest artifact hash is invalid: ${artifact.fileName}`);
    }
    if (!Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes < 0) {
      throw new Error(`Manifest artifact size is invalid: ${artifact.fileName}`);
    }
  }
  const expectedLineage = lineageFromArtifacts(manifest.artifacts, manifest.dryRun);
  if (JSON.stringify(expectedLineage) !== JSON.stringify(manifest.signingLineage)) {
    throw new Error("Manifest signingLineage does not match its artifact certificates");
  }
  const expectedReleaseId = computeReleaseId({
    appVersion: version,
    buildNumber,
    channel: manifest.channel,
    sourceCommit: manifest.sourceCommit,
    dryRun: manifest.dryRun,
    artifacts: manifest.artifacts,
  });
  if (manifest.releaseId !== expectedReleaseId) {
    throw new Error("Manifest releaseId does not match its artifact metadata");
  }
  const directApk = manifest.artifacts.find(
    (artifact) => artifact.platform === "android" && artifact.format === "apk",
  );
  if (
    manifest.rollback?.schemaVersion !== ROLLBACK_PLAN_SCHEMA_VERSION ||
    manifest.rollback.currentBuildNumber !== buildNumber ||
    manifest.rollback.previousBuildNumber !== previous ||
    manifest.rollback.minimumCompatibleBuildNumber !==
      manifest.lineageBaseline.minimumCompatibleBuildNumber ||
    manifest.rollback.policy?.minimumReplacementBuildNumber !== buildNumber + 1 ||
    manifest.rollback.policy?.forwardOnlyVersioning !== true ||
    manifest.rollback.archive?.workflowArtifactRetentionDays !== 90 ||
    JSON.stringify(manifest.rollback.archive?.lastKnownGoodDirectApk) !==
      JSON.stringify(manifest.lineageBaseline.lastDirectApk) ||
    JSON.stringify(manifest.rollback.archive?.currentDirectApk) !==
      JSON.stringify({ fileName: directApk.fileName, sha256: directApk.sha256 })
  ) {
    throw new Error("Manifest rollback metadata is inconsistent");
  }
  if (!Array.isArray(manifest.externalGates)) {
    throw new Error("Manifest externalGates must be an array");
  }
  return manifest;
}

export function assertReleaseManifestForUpload(
  manifest,
  {
    platform,
    format,
    distributionChannel,
    expectedCertificateSha256,
    expectedSourceCommit,
    expectedAppVersion,
    expectedBuildNumber,
  },
) {
  validateMobileManifest(manifest, { requireRelease: true });
  if (!/^[0-9a-f]{40}$/i.test(String(expectedSourceCommit ?? ""))) {
    throw new Error("Expected source commit must be a 40-character commit ID");
  }
  if (manifest.sourceCommit !== String(expectedSourceCommit).toLowerCase()) {
    throw new Error("Manifest source commit does not match the expected workflow commit");
  }
  if (!expectedAppVersion || manifest.appVersion !== String(expectedAppVersion)) {
    throw new Error("Manifest app version does not match the expected release version");
  }
  const normalizedExpectedBuild = validateBuildNumber(
    expectedBuildNumber,
    "expectedBuildNumber",
  );
  if (manifest.buildNumber !== normalizedExpectedBuild) {
    throw new Error("Manifest build number does not match the expected release build");
  }
  const entries = manifest.artifacts.filter(
    (artifact) =>
      artifact.platform === platform &&
      artifact.format === format &&
      artifact.distributionChannel === distributionChannel,
  );
  if (entries.length !== 1) throw new Error("Expected exactly one matching manifest artifact");
  const entry = entries[0];
  if (entry.signatureStatus !== "verified") {
    throw new Error("Manifest artifact is not signature-verified");
  }
  const expectedCertificate = normalizeCertificateSha256(expectedCertificateSha256);
  if (entry.certificateSha256 !== expectedCertificate) {
    throw new Error("Manifest certificate lineage does not match the expected certificate");
  }
  return entry;
}

export function verifyFileAgainstManifest(
  manifest,
  filePath,
  expectedFileName = path.basename(filePath),
) {
  validateMobileManifest(manifest);
  const matches = manifest.artifacts.filter((artifact) => artifact.fileName === expectedFileName);
  if (matches.length !== 1) throw new Error(`Artifact not present in manifest: ${expectedFileName}`);
  const entry = matches[0];
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size !== entry.sizeBytes) {
    throw new Error(`Size mismatch for ${expectedFileName}`);
  }
  const actual = sha256File(filePath);
  if (actual !== entry.sha256) {
    throw new Error(`SHA-256 mismatch for ${expectedFileName}`);
  }
  return entry;
}

function writeTextAtomic(filePath, contents) {
  const temporary = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, contents);
  fs.renameSync(temporary, filePath);
}

function parseArgs(argv) {
  const allowed = new Set([
    "--input-dir",
    "--metadata-dir",
    "--output-dir",
    "--version",
    "--build-number",
    "--channel",
    "--commit",
    "--dry-run",
    "--previous-build-number",
    "--platforms",
    "--publish-android-play",
    "--publish-ios-testflight",
    "--lineage-file",
    "--generated-at",
  ]);
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!allowed.has(flag) || value === undefined || value.startsWith("--")) {
      throw new Error(`Invalid argument near ${flag ?? ""}`);
    }
    values[flag.slice(2)] = value;
  }
  return values;
}

function parseBooleanFlag(value, label) {
  if (value === undefined) return false;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${label} must be true or false`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  for (const required of [
    "input-dir",
    "metadata-dir",
    "output-dir",
    "version",
    "build-number",
    "channel",
    "dry-run",
  ]) {
    if (!args[required]) throw new Error(`--${required} is required`);
  }
  const outputDir = path.resolve(args["output-dir"]);
  fs.mkdirSync(outputDir, { recursive: true });
  const { manifest, candidateRecord, rollback, rollbackMarkdown, checksums } = buildMobileManifest({
    artifactDir: path.resolve(args["input-dir"]),
    metadataDir: path.resolve(args["metadata-dir"]),
    version: args.version,
    buildNumber: args["build-number"],
    channel: args.channel,
    sourceCommit: args.commit ?? process.env.GITHUB_SHA ?? "",
    generatedAt: args["generated-at"] ?? new Date().toISOString(),
    dryRun: parseBooleanFlag(args["dry-run"], "--dry-run"),
    previousBuildNumber: args["previous-build-number"] ?? 0,
    requiredPlatforms: (args.platforms ?? "android,ios").split(",").filter(Boolean),
    publishAndroidPlay: parseBooleanFlag(
      args["publish-android-play"],
      "--publish-android-play",
    ),
    publishIosTestflight: parseBooleanFlag(
      args["publish-ios-testflight"],
      "--publish-ios-testflight",
    ),
    lineageLedger: loadReleaseLineage(args["lineage-file"]),
  });
  const manifestPath = path.join(outputDir, "mobile-release-manifest.json");
  writeTextAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  writeTextAtomic(path.join(outputDir, "SHA256SUMS.txt"), checksums);
  writeTextAtomic(
    path.join(outputDir, "candidate-record.json"),
    `${JSON.stringify(candidateRecord, null, 2)}\n`,
  );
  writeTextAtomic(
    path.join(outputDir, "rollback-plan.json"),
    `${JSON.stringify(rollback, null, 2)}\n`,
  );
  writeTextAtomic(path.join(outputDir, "ROLLBACK.md"), rollbackMarkdown);
  process.stdout.write(`${manifestPath}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
