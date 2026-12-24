import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  MANIFEST_SCHEMA_VERSION,
  assertReleaseManifestForUpload,
  buildMobileManifest,
  classifyMobileArtifact,
  validateMobileManifest,
  verifyFileAgainstManifest,
} from "./generate-mobile-manifest.mjs";
import {
  ANDROID_APPLICATION_ID,
  CERT_A,
  CERT_B,
  COMMIT,
  IOS_BUNDLE_ID,
  IOS_PROFILE_EXPIRES_AT,
  IOS_PROFILE_SPECIFIER,
  IOS_PROFILE_UUID,
  IOS_TEAM_ID,
  createArtifactFixture,
  emptyLineage,
  here,
  manifestOptions,
  releasedLineage,
} from "./release-test-fixtures.mjs";
import {
  assertAndroidEmbeddedIdentity,
  assertSignedJarsignerOutput,
  assertUnsignedJarsignerOutput,
  assertUnsignedKeytoolOutput,
  buildWindowsBatchInvocation,
  normalizeCertificateSha256,
  parseAapt2Badging,
  parseApksignerCertificates,
  parseBundletoolManifest,
  parseKeytoolCertificates,
} from "./verify-android-artifacts.mjs";

test("Android-only dry-run manifest is explicitly unverified and records exact external gates", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-mobile-dry-"));
  try {
    const fixture = createArtifactFixture({ root, dryRun: true, platforms: ["android"] });
    const built = buildMobileManifest(manifestOptions(fixture));
    assert.equal(built.manifest.schemaVersion, MANIFEST_SCHEMA_VERSION);
    assert.deepEqual(built.manifest.platforms, ["android"]);
    assert.equal(built.manifest.candidateStatus, "unsigned-test-candidate");
    assert.deepEqual(built.manifest.signingLineage.android, {
      status: "unsigned",
      uploadCertificateSha256: null,
      distributionChannel: "direct",
    });
    assert.equal(built.manifest.signingLineage.ios.status, "not-built");
    assert.ok(
      built.manifest.artifacts.every(
        (artifact) =>
          artifact.applicationId === ANDROID_APPLICATION_ID &&
          artifact.versionName === "0.1.0" &&
          artifact.versionCode === 42,
      ),
    );
    assert.ok(
      built.manifest.externalGates.some(
        (gate) =>
          gate.platform === "ios" &&
          gate.stage === "unsigned-simulator-build" &&
          gate.status === "not-run",
      ),
    );
    assert.ok(
      built.manifest.externalGates.some(
        (gate) =>
          gate.platform === "ios" &&
          gate.stage === "signed-ipa-testflight" &&
          gate.status === "external-required",
      ),
    );
    assert.equal(built.candidateRecord.submission.performed, false);
    assert.equal(built.candidateRecord.submission.state, "not-submitted");
    assert.equal(built.rollback.policy.minimumReplacementBuildNumber, 43);
    assert.equal(built.rollback.archive.workflowArtifactRetentionDays, 90);
    assert.equal(built.rollback.archive.currentDirectApk.sha256.length, 64);
    assert.match(built.checksums, /^[0-9a-f]{64}  Sovrel_0\.1\.0_42_play\.aab/m);
    assert.doesNotThrow(() => validateMobileManifest(built.manifest));
    assert.throws(
      () =>
        assertReleaseManifestForUpload(built.manifest, {
          platform: "android",
          format: "aab",
          distributionChannel: "google-play-upload",
          expectedCertificateSha256: CERT_A,
          expectedSourceCommit: COMMIT,
          expectedAppVersion: "0.1.0",
          expectedBuildNumber: 42,
        }),
      /Dry-run manifest/,
    );
    const apk = path.join(fixture.artifactDir, "Sovrel_0.1.0_42_direct.apk");
    assert.equal(verifyFileAgainstManifest(built.manifest, apk).format, "apk");
    fs.appendFileSync(apk, "tamper");
    assert.throws(() => verifyFileAgainstManifest(built.manifest, apk), /Size mismatch/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("signed manifest requires both platforms, matching pins and pinned certificate lineage", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-mobile-signed-"));
  try {
    const fixture = createArtifactFixture({ root, dryRun: false });
    const built = buildMobileManifest(
      manifestOptions(fixture, {
        dryRun: false,
        previousBuildNumber: 12,
        requiredPlatforms: ["android", "ios"],
        lineageLedger: releasedLineage(),
      }),
    );
    assert.equal(built.manifest.candidateStatus, "signed-release-candidate");
    assert.equal(built.manifest.signingLineage.android.uploadCertificateSha256, CERT_A);
    assert.equal(built.manifest.signingLineage.ios.distributionCertificateSha256, CERT_B);
    assert.deepEqual(
      {
        teamId: built.manifest.signingLineage.ios.teamId,
        provisioningProfileUuid: built.manifest.signingLineage.ios.provisioningProfileUuid,
        provisioningProfileSpecifier:
          built.manifest.signingLineage.ios.provisioningProfileSpecifier,
        provisioningProfileExpiresAt:
          built.manifest.signingLineage.ios.provisioningProfileExpiresAt,
      },
      {
        teamId: IOS_TEAM_ID,
        provisioningProfileUuid: IOS_PROFILE_UUID,
        provisioningProfileSpecifier: IOS_PROFILE_SPECIFIER,
        provisioningProfileExpiresAt: IOS_PROFILE_EXPIRES_AT,
      },
    );
    const iosArtifact = built.manifest.artifacts.find((artifact) => artifact.platform === "ios");
    assert.equal(iosArtifact.applicationId, IOS_BUNDLE_ID);
    assert.equal(iosArtifact.versionName, "0.1.0");
    assert.equal(iosArtifact.versionCode, 42);
    assert.equal(built.manifest.rollback.previousRelease.lastDirectApk.sha256, "e".repeat(64));
    assert.equal(built.manifest.rollback.minimumCompatibleBuildNumber, 8);
    assert.ok(
      built.manifest.externalGates.some(
        (gate) => gate.stage === "google-play-submission" && gate.status === "not-requested",
      ),
    );
    const aab = path.join(fixture.artifactDir, "Sovrel_0.1.0_42_play.aab");
    assert.equal(
      assertReleaseManifestForUpload(built.manifest, {
        platform: "android",
        format: "aab",
        distributionChannel: "google-play-upload",
        expectedCertificateSha256: CERT_A,
        expectedSourceCommit: COMMIT,
        expectedAppVersion: "0.1.0",
        expectedBuildNumber: 42,
        expectedLineage: releasedLineage(),
        expectedApplicationIds: {
          android: ANDROID_APPLICATION_ID,
          ios: IOS_BUNDLE_ID,
        },
      }).format,
      "aab",
    );
    assert.throws(
      () =>
        assertReleaseManifestForUpload(built.manifest, {
          platform: "android",
          format: "aab",
          distributionChannel: "google-play-upload",
          expectedCertificateSha256: CERT_A,
          expectedSourceCommit: COMMIT,
          expectedAppVersion: "0.1.0",
          expectedBuildNumber: 42,
          expectedLineage: emptyLineage(),
        }),
      /lineageBaseline does not match/,
    );
    assert.throws(
      () =>
        assertReleaseManifestForUpload(built.manifest, {
          platform: "android",
          format: "aab",
          distributionChannel: "google-play-upload",
          expectedCertificateSha256: CERT_A,
          expectedSourceCommit: COMMIT,
          expectedAppVersion: "0.1.0",
          expectedBuildNumber: 42,
          expectedApplicationIds: { android: "com.example.wrong" },
        }),
      /applicationId .* does not match app config/,
    );
    assert.throws(
      () =>
        assertReleaseManifestForUpload(built.manifest, {
          platform: "android",
          format: "aab",
          distributionChannel: "google-play-upload",
          expectedCertificateSha256: "9".repeat(64),
          expectedSourceCommit: COMMIT,
          expectedAppVersion: "0.1.0",
          expectedBuildNumber: 42,
        }),
      /certificate lineage/,
    );
    assert.throws(
      () =>
        assertReleaseManifestForUpload(built.manifest, {
          platform: "android",
          format: "aab",
          distributionChannel: "google-play-upload",
          expectedCertificateSha256: CERT_A,
          expectedSourceCommit: "1".repeat(40),
          expectedAppVersion: "0.1.0",
          expectedBuildNumber: 42,
        }),
      /source commit/,
    );
    assert.throws(
      () =>
        assertReleaseManifestForUpload(built.manifest, {
          platform: "android",
          format: "aab",
          distributionChannel: "google-play-upload",
          expectedCertificateSha256: CERT_A,
          expectedSourceCommit: COMMIT,
          expectedAppVersion: "9.9.9",
          expectedBuildNumber: 42,
        }),
      /app version/,
    );
    assert.throws(
      () =>
        assertReleaseManifestForUpload(built.manifest, {
          platform: "android",
          format: "aab",
          distributionChannel: "google-play-upload",
          expectedCertificateSha256: CERT_A,
          expectedSourceCommit: COMMIT,
          expectedAppVersion: "0.1.0",
          expectedBuildNumber: 43,
        }),
      /build number/,
    );
    assert.equal(verifyFileAgainstManifest(built.manifest, aab).fileName, path.basename(aab));

    const tampered = structuredClone(built.manifest);
    tampered.signingLineage.android.uploadCertificateSha256 = "9".repeat(64);
    assert.throws(() => validateMobileManifest(tampered), /signingLineage/);
    const tamperedIosIdentity = structuredClone(built.manifest);
    tamperedIosIdentity.signingLineage.ios.teamId = "ZZZZZ99999";
    assert.throws(() => validateMobileManifest(tamperedIosIdentity), /signingLineage/);
    const tamperedVersion = structuredClone(built.manifest);
    const versionArtifact = tamperedVersion.artifacts.find((artifact) => artifact.platform === "ios");
    versionArtifact.versionName = "9.9.9";
    assert.throws(
      () => validateMobileManifest(tamperedVersion),
      /version does not match release metadata/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("manifest rejects mismatched Android signers, missing iOS release artifact and mode leaks", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-mobile-negative-"));
  try {
    const badCertRoot = path.join(root, "bad-cert");
    const badCert = createArtifactFixture({
      root: badCertRoot,
      dryRun: false,
      androidCert: CERT_A,
    });
    const metadata = JSON.parse(
      fs.readFileSync(path.join(badCert.metadataDir, "aab.json"), "utf8"),
    );
    metadata.certificateSha256 = "9".repeat(64);
    fs.writeFileSync(
      path.join(badCert.metadataDir, "aab.json"),
      `${JSON.stringify(metadata, null, 2)}\n`,
    );
    assert.throws(
      () =>
        buildMobileManifest(
          manifestOptions(badCert, {
            dryRun: false,
            previousBuildNumber: 12,
            requiredPlatforms: ["android", "ios"],
            lineageLedger: releasedLineage(),
          }),
        ),
      /share one upload certificate/,
    );

    const noIosRoot = path.join(root, "no-ios");
    const noIos = createArtifactFixture({
      root: noIosRoot,
      dryRun: true,
      platforms: ["android"],
    });
    assert.throws(
      () =>
        buildMobileManifest(
          manifestOptions(noIos, {
            dryRun: false,
            previousBuildNumber: 12,
            requiredPlatforms: ["android"],
            lineageLedger: releasedLineage(),
          }),
        ),
      /requires both Android and iOS/,
    );

    const verifiedDryRoot = path.join(root, "verified-dry");
    const verifiedDry = createArtifactFixture({ root: verifiedDryRoot, dryRun: false });
    assert.throws(
      () =>
        buildMobileManifest(
          manifestOptions(verifiedDry, {
            dryRun: true,
            requiredPlatforms: ["android", "ios"],
          }),
        ),
      /Artifact set does not match/,
    );

    const badVersionRoot = path.join(root, "bad-version");
    const badVersion = createArtifactFixture({
      root: badVersionRoot,
      dryRun: true,
      platforms: ["android"],
    });
    const badVersionMetadata = JSON.parse(
      fs.readFileSync(path.join(badVersion.metadataDir, "apk.json"), "utf8"),
    );
    badVersionMetadata.versionName = "0.1.1";
    fs.writeFileSync(
      path.join(badVersion.metadataDir, "apk.json"),
      `${JSON.stringify(badVersionMetadata, null, 2)}\n`,
    );
    assert.throws(
      () => buildMobileManifest(manifestOptions(badVersion)),
      /Embedded versionName 0\.1\.1 does not match 0\.1\.0/,
    );

    const badAppIdRoot = path.join(root, "bad-app-id");
    const badAppId = createArtifactFixture({
      root: badAppIdRoot,
      dryRun: true,
      platforms: ["android"],
      androidApplicationId: "com.example.wrong",
    });
    assert.throws(
      () => buildMobileManifest(manifestOptions(badAppId)),
      /Embedded applicationId com\.example\.wrong does not match/,
    );

    const teamMismatchRoot = path.join(root, "team-mismatch");
    const teamMismatch = createArtifactFixture({
      root: teamMismatchRoot,
      dryRun: false,
      iosTeamId: "ZZZZZ99999",
    });
    assert.throws(
      () =>
        buildMobileManifest(
          manifestOptions(teamMismatch, {
            dryRun: false,
            previousBuildNumber: 12,
            requiredPlatforms: ["android", "ios"],
            lineageLedger: releasedLineage(),
          }),
        ),
      /iOS Team ID does not match durable signing lineage/,
    );

    const profileRegressionRoot = path.join(root, "profile-regression");
    const profileRegression = createArtifactFixture({
      root: profileRegressionRoot,
      dryRun: false,
      iosProfileExpiresAt: "2027-01-01T00:00:00.000Z",
    });
    assert.throws(
      () =>
        buildMobileManifest(
          manifestOptions(profileRegression, {
            dryRun: false,
            previousBuildNumber: 12,
            requiredPlatforms: ["android", "ios"],
            lineageLedger: releasedLineage(),
          }),
        ),
      /expiration cannot move backward/,
    );

    const expiredProfileRoot = path.join(root, "expired-profile");
    const expiredProfile = createArtifactFixture({
      root: expiredProfileRoot,
      dryRun: false,
      iosProfileExpiresAt: "2026-01-01T00:00:00.000Z",
    });
    assert.throws(
      () =>
        buildMobileManifest(
          manifestOptions(expiredProfile, {
            dryRun: false,
            previousBuildNumber: 12,
            requiredPlatforms: ["android", "ios"],
            lineageLedger: releasedLineage(),
          }),
        ),
      /iOS provisioning profile is expired/,
    );
    assert.throws(() => classifyMobileArtifact("../escape.apk"), /Unsafe artifact filename/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("manifest CLI writes checksum, candidate and rollback files without local paths", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-mobile-cli-"));
  try {
    const fixture = createArtifactFixture({ root, dryRun: true, platforms: ["android"] });
    const lineageFile = path.join(root, "lineage.json");
    fs.writeFileSync(lineageFile, JSON.stringify(emptyLineage(), null, 2));
    const outputDir = path.join(root, "out");
    execFileSync(
      process.execPath,
      [
        path.join(here, "generate-mobile-manifest.mjs"),
        "--input-dir",
        fixture.artifactDir,
        "--metadata-dir",
        fixture.metadataDir,
        "--output-dir",
        outputDir,
        "--version",
        "0.1.0",
        "--build-number",
        "42",
        "--previous-build-number",
        "0",
        "--channel",
        "internal",
        "--commit",
        COMMIT,
        "--dry-run",
        "true",
        "--platforms",
        "android",
        "--lineage-file",
        lineageFile,
        "--generated-at",
        "2026-12-23T00:00:00.000Z",
      ],
      { encoding: "utf8" },
    );
    for (const name of [
      "mobile-release-manifest.json",
      "SHA256SUMS.txt",
      "candidate-record.json",
      "rollback-plan.json",
      "ROLLBACK.md",
    ]) {
      assert.equal(fs.existsSync(path.join(outputDir, name)), true, `${name} must be written`);
    }
    const allJson = [
      "mobile-release-manifest.json",
      "candidate-record.json",
      "rollback-plan.json",
    ]
      .map((name) => fs.readFileSync(path.join(outputDir, name), "utf8"))
      .join("\n");
    assert.equal(allJson.includes(root), false);
    assert.equal(allJson.includes(os.homedir()), false);
    assert.match(allJson, /"performed": false/);
    assert.match(allJson, /"workflowArtifactRetentionDays": 90/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("release checksum CLI binds staged artifacts to version, pin, commit and checked-in lineage", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-mobile-upload-gate-"));
  try {
    const fixture = createArtifactFixture({ root, dryRun: false });
    const built = buildMobileManifest(
      manifestOptions(fixture, {
        dryRun: false,
        previousBuildNumber: 12,
        requiredPlatforms: ["android", "ios"],
        lineageLedger: releasedLineage(),
      }),
    );
    const manifestPath = path.join(root, "manifest.json");
    const lineagePath = path.join(root, "lineage.json");
    const emptyLineagePath = path.join(root, "empty-lineage.json");
    fs.writeFileSync(manifestPath, JSON.stringify(built.manifest));
    fs.writeFileSync(lineagePath, JSON.stringify(releasedLineage()));
    fs.writeFileSync(emptyLineagePath, JSON.stringify(emptyLineage()));
    const aab = path.join(fixture.artifactDir, "Sovrel_0.1.0_42_play.aab");
    const baseArgs = [
      path.join(here, "verify-artifact-checksum.mjs"),
      "--manifest",
      manifestPath,
      "--file",
      aab,
      "--require-release",
      "--platform",
      "android",
      "--format",
      "aab",
      "--distribution-channel",
      "google-play-upload",
      "--expected-certificate-sha256",
      CERT_A,
      "--source-commit",
      COMMIT,
      "--expected-version",
      "0.1.0",
      "--expected-build-number",
      "42",
    ];
    const output = execFileSync(
      process.execPath,
      [...baseArgs, "--lineage-file", lineagePath],
      { encoding: "utf8" },
    );
    assert.equal(JSON.parse(output).signatureStatus, "verified");

    const mismatch = spawnSync(
      process.execPath,
      [...baseArgs, "--lineage-file", emptyLineagePath],
      { encoding: "utf8" },
    );
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /lineageBaseline does not match/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Android signature parsers normalize and reject ambiguous signers and unsigned claims", () => {
  const hex = "AB".repeat(32);
  const colon = hex.match(/../g).join(":");
  assert.equal(normalizeCertificateSha256(colon), hex.toLowerCase());
  assert.throws(() => normalizeCertificateSha256(`prefix-${hex}`), /could not be parsed/);
  assert.equal(
    parseApksignerCertificates(`Signer #1 certificate SHA-256 digest: ${colon}\n`),
    hex.toLowerCase(),
  );
  assert.equal(
    parseKeytoolCertificates(`Certificate fingerprints:\n SHA256: ${colon}\n`),
    hex.toLowerCase(),
  );
  assert.throws(
    () =>
      parseApksignerCertificates(
        `Signer #1 certificate SHA-256 digest: ${colon}\nSigner #2 certificate SHA-256 digest: ${colon}\n`,
      ),
    /multiple signer/,
  );
  assert.throws(
    () =>
      parseKeytoolCertificates(
        `Signer #1:\nCertificate fingerprints:\n SHA256: ${colon}\nSigner #2:\nCertificate fingerprints:\n SHA256: ${colon}\n`,
      ),
    /multiple signer/,
  );
  assert.equal(assertSignedJarsignerOutput("jar verified.\n"), true);
  assert.equal(
    assertUnsignedJarsignerOutput("jar is unsigned. (signatures missing or not parsable)\n"),
    true,
  );
  assert.throws(() => assertSignedJarsignerOutput("jar is unsigned.\n"), /unsigned/);
  assert.throws(
    () => assertSignedJarsignerOutput("jarsigner: SHA-256 digest error\n"),
    /verification failed/,
  );
  assert.throws(() => assertUnsignedJarsignerOutput("jar verified.\n"), /unexpectedly signed/);
  assert.equal(assertUnsignedKeytoolOutput({ status: 0, output: "Not a signed jar file\n" }), true);
  assert.equal(assertUnsignedKeytoolOutput({ status: 1, output: "Not a signed jar file\n" }), true);
  assert.throws(
    () =>
      assertUnsignedKeytoolOutput({
        status: 0,
        output: `Signer #1:\nCertificate fingerprints:\n SHA256: ${colon}\n`,
      }),
    /unexpectedly signed/,
  );
  assert.throws(
    () =>
      assertUnsignedKeytoolOutput({
        status: 1,
        output: `Certificate fingerprints:\n SHA256: ${colon}\n`,
      }),
    /unexpectedly signed/,
  );
  assert.throws(
    () => assertUnsignedKeytoolOutput({ status: 0, output: "" }),
    /unexpectedly signed/,
  );
  assert.throws(
    () =>
      assertUnsignedKeytoolOutput({
        status: 1,
        output: "keytool error: java.io.FileNotFoundException\n",
      }),
    /did not report an unsigned AAB/,
  );
  const aaptOutput =
    "package: name='com.piqiuni.sovrel.mobile' versionCode='42' versionName='0.1.0' platformBuildVersionName='36'\n";
  const aaptIdentity = parseAapt2Badging(aaptOutput);
  assert.deepEqual(aaptIdentity, {
    applicationId: ANDROID_APPLICATION_ID,
    versionName: "0.1.0",
    versionCode: 42,
  });
  assert.throws(
    () =>
      assertAndroidEmbeddedIdentity("APK", aaptIdentity, {
        applicationId: ANDROID_APPLICATION_ID,
        versionName: "0.1.0",
        versionCode: 43,
      }),
    /versionCode/,
  );
  const bundletoolXml = `<manifest xmlns:android="http://schemas.android.com/apk/res/android" android:versionCode="42" android:versionName="0.1.0" package="${ANDROID_APPLICATION_ID}"></manifest>`;
  const bundletoolTextproto = `package: "${ANDROID_APPLICATION_ID}"\nversionCode: 42\nversionName: "0.1.0"\n`;
  assert.deepEqual(parseBundletoolManifest(bundletoolXml), aaptIdentity);
  assert.deepEqual(parseBundletoolManifest(bundletoolTextproto), aaptIdentity);
  assert.throws(
    () => parseBundletoolManifest("<manifest package='bad'/>"),
    /no application\/version identity/,
  );
  const invocation = buildWindowsBatchInvocation(
    "C:\\Program Files\\Android\\Sdk\\build-tools\\37.0.0\\apksigner.bat",
    ["verify", "C:\\work tree\\app.apk"],
  );
  assert.equal(
    invocation.args[3],
    '""C:\\Program Files\\Android\\Sdk\\build-tools\\37.0.0\\apksigner.bat" "verify" "C:\\work tree\\app.apk""',
  );
  assert.throws(
    () => buildWindowsBatchInvocation("apksigner.bat", ['bad"arg']),
    /unsupported control/,
  );
});
