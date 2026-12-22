import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { LINEAGE_SCHEMA_VERSION, validateReleaseLineage } from "./release-lineage.mjs";
import { buildSigningMetadata } from "./write-signing-metadata.mjs";

export const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, "..", "..");
export const mobileRoot = path.resolve(here, "..");
export const pkg = JSON.parse(fs.readFileSync(path.join(mobileRoot, "package.json"), "utf8"));
export const app = JSON.parse(fs.readFileSync(path.join(mobileRoot, "app.json"), "utf8"));
export const CERT_A = "a".repeat(64);
export const CERT_B = "b".repeat(64);
export const COMMIT = "c".repeat(40);
export const PREVIOUS_RELEASE_ID = "d".repeat(64);
export const ANDROID_APPLICATION_ID = "com.piqiuni.sovrel.mobile";
export const IOS_BUNDLE_ID = "com.piqiuni.sovrel.mobile";
export const IOS_TEAM_ID = "ABCDE12345";
export const IOS_PROFILE_UUID = "11111111-2222-3333-4444-555555555555";
export const IOS_PROFILE_SPECIFIER = "Sovrel App Store";
export const IOS_PROFILE_EXPIRES_AT = "2027-12-31T00:00:00.000Z";

export function emptyLineage() {
  return validateReleaseLineage({
    schemaVersion: LINEAGE_SCHEMA_VERSION,
    lastReleasedVersion: null,
    lastReleasedBuildNumber: 0,
    minimumCompatibleBuildNumber: 0,
    androidUploadCertificateSha256: null,
    iosDistributionCertificateSha256: null,
    iosTeamId: null,
    iosProvisioningProfileUuid: null,
    iosProvisioningProfileSpecifier: null,
    iosProvisioningProfileExpiresAt: null,
    lastDirectApk: null,
    releases: [],
  });
}

export function releasedLineage() {
  return validateReleaseLineage({
    schemaVersion: LINEAGE_SCHEMA_VERSION,
    lastReleasedVersion: "0.1.0",
    lastReleasedBuildNumber: 12,
    minimumCompatibleBuildNumber: 8,
    androidUploadCertificateSha256: CERT_A,
    iosDistributionCertificateSha256: CERT_B,
    iosTeamId: IOS_TEAM_ID,
    iosProvisioningProfileUuid: IOS_PROFILE_UUID,
    iosProvisioningProfileSpecifier: IOS_PROFILE_SPECIFIER,
    iosProvisioningProfileExpiresAt: IOS_PROFILE_EXPIRES_AT,
    lastDirectApk: {
      fileName: "Sovrel_0.1.0_12_direct.apk",
      sha256: "e".repeat(64),
      releaseId: PREVIOUS_RELEASE_ID,
    },
    releases: [
      {
        version: "0.1.0",
        buildNumber: 12,
        channel: "internal",
        sourceCommit: COMMIT,
        releaseId: PREVIOUS_RELEASE_ID,
      },
    ],
  });
}

export function createArtifactFixture({
  root,
  version = "0.1.0",
  buildNumber = 42,
  dryRun = true,
  platforms = ["android", "ios"],
  androidCert = CERT_A,
  iosCert = CERT_B,
  androidApplicationId = ANDROID_APPLICATION_ID,
  iosBundleId = IOS_BUNDLE_ID,
  iosTeamId = IOS_TEAM_ID,
  iosProfileUuid = IOS_PROFILE_UUID,
  iosProfileSpecifier = IOS_PROFILE_SPECIFIER,
  iosProfileExpiresAt = IOS_PROFILE_EXPIRES_AT,
}) {
  const artifactDir = path.join(root, "artifacts");
  const metadataDir = path.join(root, "metadata");
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.mkdirSync(metadataDir, { recursive: true });
  const records = [];
  const add = (spec, status, certificateSha256) => {
    const fileName = `Sovrel_${version}_${buildNumber}_${spec.suffix}`;
    fs.writeFileSync(path.join(artifactDir, fileName), `${fileName}\n`);
    const metadata = buildSigningMetadata({
      fileName,
      platform: spec.platform,
      format: spec.format,
      distributionChannel: spec.distributionChannel,
      signatureStatus: status,
      certificateSha256,
      applicationId: spec.platform === "android" ? androidApplicationId : iosBundleId,
      versionName: version,
      versionCode: buildNumber,
      teamId: spec.platform === "ios" && status === "verified" ? iosTeamId : null,
      provisioningProfileUuid:
        spec.platform === "ios" && status === "verified" ? iosProfileUuid : null,
      provisioningProfileSpecifier:
        spec.platform === "ios" && status === "verified" ? iosProfileSpecifier : null,
      provisioningProfileExpiresAt:
        spec.platform === "ios" && status === "verified" ? iosProfileExpiresAt : null,
    });
    fs.writeFileSync(
      path.join(metadataDir, `${spec.format}.json`),
      `${JSON.stringify(metadata, null, 2)}\n`,
    );
    records.push({ fileName, ...spec, status, certificateSha256 });
  };
  if (dryRun) {
    add(
      {
        platform: "android",
        format: "apk",
        distributionChannel: "direct",
        suffix: "direct.apk",
      },
      "unsigned-dry-run",
      null,
    );
    add(
      {
        platform: "android",
        format: "aab",
        distributionChannel: "google-play-upload",
        suffix: "play.aab",
      },
      "unsigned-dry-run",
      null,
    );
    if (platforms.includes("ios")) {
      add(
        {
          platform: "ios",
          format: "simulator-zip",
          distributionChannel: "simulator",
          suffix: "ios-simulator.zip",
        },
        "unsigned-simulator",
        null,
      );
    }
  } else {
    add(
      {
        platform: "android",
        format: "apk",
        distributionChannel: "direct",
        suffix: "direct.apk",
      },
      "verified",
      androidCert,
    );
    add(
      {
        platform: "android",
        format: "aab",
        distributionChannel: "google-play-upload",
        suffix: "play.aab",
      },
      "verified",
      androidCert,
    );
    add(
      {
        platform: "ios",
        format: "ipa",
        distributionChannel: "app-store-connect",
        suffix: "app-store.ipa",
      },
      "verified",
      iosCert,
    );
  }
  return { artifactDir, metadataDir, records };
}

export function manifestOptions(fixture, overrides = {}) {
  return {
    artifactDir: fixture.artifactDir,
    metadataDir: fixture.metadataDir,
    version: "0.1.0",
    buildNumber: 42,
    previousBuildNumber: 0,
    channel: "internal",
    sourceCommit: COMMIT,
    generatedAt: "2026-12-23T00:00:00.000Z",
    dryRun: true,
    requiredPlatforms: ["android"],
    lineageLedger: emptyLineage(),
    expectedApplicationIds: {
      android: ANDROID_APPLICATION_ID,
      ios: IOS_BUNDLE_ID,
    },
    ...overrides,
  };
}

export function workflowJobs(source) {
  const lines = source.split(/\r?\n/);
  const jobsIndex = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  assert.ok(jobsIndex >= 0, "workflow must define jobs");
  const blocks = new Map();
  let current = null;
  for (const line of lines.slice(jobsIndex + 1)) {
    const match = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (match) {
      current = match[1];
      blocks.set(current, []);
      continue;
    }
    if (current) blocks.get(current).push(line);
  }
  return new Map([...blocks].map(([name, entries]) => [name, entries.join("\n")]));
}

export function assertNoSecretsInRunBlocks(label, source) {
  const lines = source.split(/\r?\n/);
  let runIndent = null;
  for (const line of lines) {
    const indent = line.search(/\S/);
    if (runIndent !== null && line.trim() && indent <= runIndent) runIndent = null;
    if (runIndent === null && /^\s*run:\s*\|/.test(line)) runIndent = indent;
    if (runIndent !== null && line.includes("${{ secrets.")) {
      assert.fail(`${label} interpolates a secret inside a run block: ${line}`);
    }
  }
}

export function assertSecretExpressionsAreStepEnv(label, source) {
  for (const line of source.split(/\r?\n/).filter((entry) => entry.includes("${{ secrets."))) {
    assert.match(
      line,
      /^\s+[A-Z][A-Z0-9_]*:\s*\$\{\{\s*secrets\.[A-Z0-9_]+\s*\}\}\s*$/,
      `${label} must bind secrets only through step env`,
    );
  }
}
