#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  MANIFEST_SCHEMA_VERSION,
  classifyMobileArtifact,
  computeReleaseId,
  expectedArtifactName,
  expectedSpecs,
  lineageFromArtifacts,
  sha256File,
  validateArtifactBinding,
  validateBuildNumber,
  validateChannel,
  validateIosSigningContinuity,
  validateMetadataRecord,
  validatePlatforms,
  validateSourceCommit,
  validateVersion,
} from "./release-manifest-schema.mjs";
import { loadReleaseLineage, validateReleaseLineage } from "./release-lineage.mjs";
import {
  buildCandidateRecord,
  buildExternalGates,
  buildRollbackPlan,
  renderRollbackMarkdown,
} from "./release-records.mjs";

export {
  MANIFEST_SCHEMA_VERSION,
  classifyMobileArtifact,
  expectedArtifactName,
  sha256File,
} from "./release-manifest-schema.mjs";
export {
  assertReleaseManifestForUpload,
  validateMobileManifest,
  verifyFileAgainstManifest,
} from "./release-manifest-validation.mjs";

function readJson(filePath, label) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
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
  expectedApplicationIds = null,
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
    validateArtifactBinding(metadata, {
      versionName: normalizedVersion,
      versionCode: normalizedBuild,
      applicationIds: expectedApplicationIds,
    });
    const fullPath = path.join(artifactDir, name);
    const stat = fs.statSync(fullPath);
    artifacts.push({
      ...classifyMobileArtifact(name),
      signatureStatus: metadata.signatureStatus,
      certificateSha256: metadata.certificateSha256,
      applicationId: metadata.applicationId,
      versionName: metadata.versionName,
      versionCode: metadata.versionCode,
      teamId: metadata.teamId,
      provisioningProfileUuid: metadata.provisioningProfileUuid,
      provisioningProfileSpecifier: metadata.provisioningProfileSpecifier,
      provisioningProfileExpiresAt: metadata.provisioningProfileExpiresAt,
      sizeBytes: stat.size,
      sha256: sha256File(fullPath),
    });
  }
  artifacts.sort((left, right) =>
    left.fileName < right.fileName ? -1 : left.fileName > right.fileName ? 1 : 0,
  );

  const signingLineage = lineageFromArtifacts(artifacts, isDryRun);
  const lineageBaseline = {
    schemaVersion: baseline.schemaVersion,
    lastReleasedVersion: baseline.lastReleasedVersion,
    lastReleasedBuildNumber: baseline.lastReleasedBuildNumber,
    minimumCompatibleBuildNumber: baseline.minimumCompatibleBuildNumber,
    androidUploadCertificateSha256: baseline.androidUploadCertificateSha256,
    iosDistributionCertificateSha256: baseline.iosDistributionCertificateSha256,
    iosTeamId: baseline.iosTeamId,
    iosProvisioningProfileUuid: baseline.iosProvisioningProfileUuid,
    iosProvisioningProfileSpecifier: baseline.iosProvisioningProfileSpecifier,
    iosProvisioningProfileExpiresAt: baseline.iosProvisioningProfileExpiresAt,
    lastDirectApk: baseline.lastDirectApk,
  };
  validateIosSigningContinuity({
    dryRun: isDryRun,
    signingLineage,
    lineageBaseline,
    generatedAt: generatedDate,
  });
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
  const here = path.dirname(fileURLToPath(import.meta.url));
  const appJson = readJson(path.join(here, "..", "app.json"), "mobile/app.json");
  const expectedApplicationIds = {
    android: appJson?.expo?.android?.package,
    ios: appJson?.expo?.ios?.bundleIdentifier,
  };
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
    expectedApplicationIds,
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
