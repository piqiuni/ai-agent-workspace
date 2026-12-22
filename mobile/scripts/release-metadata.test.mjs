import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildTrackRelease,
  createServiceAccountJwt,
  parseServiceAccountJson,
  uploadBundleToPlay,
  writePlaySubmissionReceipt,
} from "./google-play-upload.mjs";
import { buildIosExportOptions } from "./prepare-ios-export-options.mjs";
import {
  LINEAGE_SCHEMA_VERSION,
  validateReleaseLineage,
} from "./release-lineage.mjs";
import { resolveReleaseMetadata } from "./release-metadata.mjs";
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
  PREVIOUS_RELEASE_ID,
  app,
  pkg,
  releasedLineage,
} from "./release-test-fixtures.mjs";
import {
  assertIosEmbeddedIdentity,
  readIosMetadata,
} from "./verify-ios-artifacts.mjs";
import {
  SIGNATURE_STATUSES,
  buildSigningMetadata,
} from "./write-signing-metadata.mjs";

test("release metadata enforces durable monotonic lineage and explicit publication gates", () => {
  const baseline = releasedLineage();
  const metadata = resolveReleaseMetadata({
    packageJson: pkg,
    appJson: app,
    buildNumberInput: "42",
    previousBuildNumberInput: "12",
    channelInput: "internal",
    sourceCommit: COMMIT,
    dryRun: true,
    lineage: baseline,
  });
  assert.deepEqual(metadata, {
    version: pkg.version,
    buildNumber: 42,
    channel: "internal",
    sourceCommit: COMMIT,
    previousBuildNumber: 12,
    minimumCompatibleBuildNumber: 8,
    dryRun: true,
    preview: false,
    publishAndroidPlay: false,
    publishIosTestflight: false,
  });

  assert.throws(
    () =>
      resolveReleaseMetadata({
        packageJson: pkg,
        appJson: app,
        buildNumberInput: "12",
        previousBuildNumberInput: "12",
        lineage: baseline,
      }),
    /durable released build number/,
  );
  assert.throws(
    () =>
      resolveReleaseMetadata({
        packageJson: pkg,
        appJson: app,
        buildNumberInput: "42",
        previousBuildNumberInput: "11",
        lineage: baseline,
      }),
    /durable lineage lastReleasedBuildNumber=12/,
  );
  assert.throws(
    () =>
      resolveReleaseMetadata({
        packageJson: pkg,
        appJson: app,
        versionInput: "9.9.9",
        lineage: baseline,
      }),
    /must match mobile\/package.json/,
  );
  assert.throws(
    () =>
      resolveReleaseMetadata({
        packageJson: pkg,
        appJson: { ...app, expo: { ...app.expo, version: "9.9.9" } },
        lineage: baseline,
      }),
    /Version mismatch/,
  );
  assert.throws(
    () =>
      resolveReleaseMetadata({
        packageJson: pkg,
        appJson: app,
        buildNumberInput: "0",
        lineage: baseline,
      }),
    /positive decimal integer/,
  );
  assert.throws(
    () =>
      resolveReleaseMetadata({
        packageJson: pkg,
        appJson: app,
        buildNumberInput: "42",
        previousBuildNumberInput: "12",
        dryRun: true,
        publishAndroidPlay: true,
        lineage: baseline,
      }),
    /forbidden when dryRun=true/,
  );
  assert.throws(
    () =>
      resolveReleaseMetadata({
        packageJson: pkg,
        appJson: app,
        buildNumberInput: "42",
        dryRun: false,
        sourceCommit: COMMIT,
        androidExpectedCertificateSha256: CERT_A,
        iosExpectedCertificateSha256: CERT_B,
        lineage: baseline,
      }),
    /require previous_build_number/,
  );

  const release = resolveReleaseMetadata({
    packageJson: pkg,
    appJson: app,
    buildNumberInput: "42",
    previousBuildNumberInput: "12",
    sourceCommit: COMMIT,
    dryRun: false,
    androidExpectedCertificateSha256: CERT_A,
    iosExpectedCertificateSha256: CERT_B,
    lineage: baseline,
  });
  assert.equal(release.dryRun, false);
  assert.equal(release.previousBuildNumber, 12);

  const preview = resolveReleaseMetadata({
    packageJson: pkg,
    appJson: app,
    buildNumberInput: "5",
    channelInput: "internal",
    dryRun: true,
    preview: true,
    lineage: baseline,
  });
  assert.equal(preview.buildNumber, 5);
  assert.equal(preview.previousBuildNumber, 12);
  assert.equal(preview.preview, true);
  assert.throws(
    () =>
      resolveReleaseMetadata({
        packageJson: pkg,
        appJson: app,
        buildNumberInput: "42",
        previousBuildNumberInput: "12",
        dryRun: false,
        preview: true,
        lineage: baseline,
      }),
    /Preview validation requires dryRun=true/,
  );

  assert.throws(
    () =>
      resolveReleaseMetadata({
        packageJson: pkg,
        appJson: app,
        buildNumberInput: "42",
        previousBuildNumberInput: "12",
        sourceCommit: COMMIT,
        dryRun: false,
        androidExpectedCertificateSha256: "9".repeat(64),
        iosExpectedCertificateSha256: CERT_B,
        lineage: baseline,
      }),
    /does not match durable signing lineage/,
  );
  assert.throws(
    () =>
      resolveReleaseMetadata({
        packageJson: pkg,
        appJson: app,
        buildNumberInput: "42",
        previousBuildNumberInput: "12",
        sourceCommit: COMMIT,
        dryRun: false,
        androidExpectedCertificateSha256: "",
        iosExpectedCertificateSha256: CERT_B,
        lineage: baseline,
      }),
    /ANDROID_EXPECTED_UPLOAD_CERT_SHA256/,
  );
});

test("release lineage rejects non-increasing history and incomplete signing identity", () => {
  assert.throws(
    () =>
      validateReleaseLineage({
        schemaVersion: LINEAGE_SCHEMA_VERSION,
        lastReleasedVersion: "0.1.0",
        lastReleasedBuildNumber: 12,
        minimumCompatibleBuildNumber: 8,
        androidUploadCertificateSha256: null,
        iosDistributionCertificateSha256: CERT_B,
        lastDirectApk: null,
        releases: [],
      }),
    /certificate digests/,
  );
  assert.throws(
    () =>
      validateReleaseLineage({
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
          releaseId: "f".repeat(64),
        },
        releases: [
          {
            version: "0.1.0",
            buildNumber: 12,
            channel: "internal",
            sourceCommit: COMMIT,
            releaseId: PREVIOUS_RELEASE_ID,
          },
          {
            version: "0.1.0",
            buildNumber: 12,
            channel: "internal",
            sourceCommit: COMMIT,
            releaseId: "f".repeat(64),
          },
        ],
      }),
    /strictly increasing/,
  );
  assert.throws(
    () =>
      validateReleaseLineage({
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
        lastDirectApk: null,
        releases: [
          {
            version: "0.1.0",
            buildNumber: 12,
            channel: "internal",
            sourceCommit: COMMIT,
            releaseId: PREVIOUS_RELEASE_ID,
          },
        ],
      }),
    /requires lastDirectApk/,
  );
});

test("signing metadata accepts only coherent platform, channel and signature states", () => {
  assert.deepEqual(
    buildSigningMetadata({
      fileName: "Sovrel_0.1.0_42_direct.apk",
      platform: "android",
      format: "apk",
      distributionChannel: "direct",
      signatureStatus: "verified",
      certificateSha256: CERT_A.toUpperCase(),
      applicationId: ANDROID_APPLICATION_ID,
      versionName: "0.1.0",
      versionCode: 42,
    }),
    {
      fileName: "Sovrel_0.1.0_42_direct.apk",
      platform: "android",
      format: "apk",
      distributionChannel: "direct",
      signatureStatus: "verified",
      certificateSha256: CERT_A,
      applicationId: ANDROID_APPLICATION_ID,
      versionName: "0.1.0",
      versionCode: 42,
      teamId: null,
      provisioningProfileUuid: null,
      provisioningProfileSpecifier: null,
      provisioningProfileExpiresAt: null,
    },
  );
  assert.deepEqual(
    buildSigningMetadata({
      fileName: "Sovrel_0.1.0_42_app-store.ipa",
      platform: "ios",
      format: "ipa",
      distributionChannel: "app-store-connect",
      signatureStatus: "verified",
      certificateSha256: CERT_B,
      applicationId: IOS_BUNDLE_ID,
      versionName: "0.1.0",
      versionCode: 42,
      teamId: IOS_TEAM_ID,
      provisioningProfileUuid: IOS_PROFILE_UUID.toLowerCase(),
      provisioningProfileSpecifier: IOS_PROFILE_SPECIFIER,
      provisioningProfileExpiresAt: "2027-12-31T00:00:00Z",
    }),
    {
      fileName: "Sovrel_0.1.0_42_app-store.ipa",
      platform: "ios",
      format: "ipa",
      distributionChannel: "app-store-connect",
      signatureStatus: "verified",
      certificateSha256: CERT_B,
      applicationId: IOS_BUNDLE_ID,
      versionName: "0.1.0",
      versionCode: 42,
      teamId: IOS_TEAM_ID,
      provisioningProfileUuid: IOS_PROFILE_UUID,
      provisioningProfileSpecifier: IOS_PROFILE_SPECIFIER,
      provisioningProfileExpiresAt: IOS_PROFILE_EXPIRES_AT,
    },
  );
  assert.equal(SIGNATURE_STATUSES.has("ephemeral-test-only"), false);
  assert.throws(
    () =>
      buildSigningMetadata({
        fileName: "Sovrel_0.1.0_42_direct.apk",
        platform: "android",
        format: "apk",
        distributionChannel: "direct",
        signatureStatus: "verified",
        certificateSha256: null,
        applicationId: ANDROID_APPLICATION_ID,
        versionName: "0.1.0",
        versionCode: 42,
      }),
    /Verified artifacts require certificateSha256/,
  );
  assert.throws(
    () =>
      buildSigningMetadata({
        fileName: "Sovrel_0.1.0_42_direct.apk",
        platform: "android",
        format: "apk",
        distributionChannel: "direct",
        signatureStatus: "unsigned-dry-run",
        certificateSha256: CERT_A,
        applicationId: ANDROID_APPLICATION_ID,
        versionName: "0.1.0",
        versionCode: 42,
      }),
    /Unsigned artifacts must not declare/,
  );
  assert.throws(
    () =>
      buildSigningMetadata({
        fileName: "Sovrel_0.1.0_42_app-store.ipa",
        platform: "ios",
        format: "ipa",
        distributionChannel: "app-store-connect",
        signatureStatus: "verified",
        certificateSha256: null,
        applicationId: IOS_BUNDLE_ID,
        versionName: "0.1.0",
        versionCode: 42,
        teamId: IOS_TEAM_ID,
        provisioningProfileUuid: IOS_PROFILE_UUID,
        provisioningProfileSpecifier: IOS_PROFILE_SPECIFIER,
        provisioningProfileExpiresAt: IOS_PROFILE_EXPIRES_AT,
      }),
    /Verified artifacts require certificateSha256/,
  );
  assert.throws(
    () =>
      buildSigningMetadata({
        fileName: "Sovrel_0.1.0_42_ios-simulator.zip",
        platform: "ios",
        format: "simulator-zip",
        distributionChannel: "simulator",
        signatureStatus: "verified",
        certificateSha256: CERT_B,
        applicationId: IOS_BUNDLE_ID,
        versionName: "0.1.0",
        versionCode: 42,
      }),
    /Unsupported signatureStatus/,
  );
  assert.throws(
    () =>
      buildSigningMetadata({
        fileName: "../escape.apk",
        platform: "android",
        format: "apk",
        distributionChannel: "direct",
        signatureStatus: "unsigned-dry-run",
        applicationId: ANDROID_APPLICATION_ID,
        versionName: "0.1.0",
        versionCode: 42,
      }),
    /filename is unsafe/,
  );
  assert.throws(
    () =>
      buildSigningMetadata({
        fileName: "Sovrel_0.1.0_42_app-store.ipa",
        platform: "ios",
        format: "ipa",
        distributionChannel: "app-store-connect",
        signatureStatus: "verified",
        certificateSha256: CERT_B,
        applicationId: IOS_BUNDLE_ID,
        versionName: "0.1.0",
        versionCode: 42,
        teamId: null,
        provisioningProfileUuid: null,
        provisioningProfileSpecifier: null,
        provisioningProfileExpiresAt: null,
      }),
    /Verified iOS IPA requires teamId/,
  );
  assert.throws(
    () =>
      buildSigningMetadata({
        fileName: "Sovrel_0.1.0_42_app-store.ipa",
        platform: "ios",
        format: "ipa",
        distributionChannel: "app-store-connect",
        signatureStatus: "verified",
        certificateSha256: CERT_B,
        applicationId: IOS_BUNDLE_ID,
        versionName: "0.1.0",
        versionCode: 42,
        teamId: IOS_TEAM_ID,
        provisioningProfileUuid: "not-a-uuid",
        provisioningProfileSpecifier: IOS_PROFILE_SPECIFIER,
        provisioningProfileExpiresAt: IOS_PROFILE_EXPIRES_AT,
      }),
    /provisioningProfileUuid/,
  );
  assert.throws(
    () =>
      buildSigningMetadata({
        fileName: "Sovrel_0.1.0_42_direct.apk",
        platform: "android",
        format: "apk",
        distributionChannel: "direct",
        signatureStatus: "verified",
        certificateSha256: CERT_A,
        applicationId: ANDROID_APPLICATION_ID,
        versionName: "0.1.0",
        versionCode: 42,
        teamId: IOS_TEAM_ID,
      }),
    /only allowed on a verified iOS IPA/,
  );
});

test("iOS PlistBuddy metadata binding rejects bundle, version and build mismatches", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-ios-meta-"));
  try {
    const appPath = path.join(root, "Sovrel.app");
    fs.mkdirSync(appPath);
    fs.writeFileSync(path.join(appPath, "Info.plist"), "fixture");
    const values = {
      "Print :CFBundleIdentifier": IOS_BUNDLE_ID,
      "Print :CFBundleShortVersionString": "0.1.0",
      "Print :CFBundleVersion": "42",
    };
    const calls = [];
    const metadata = readIosMetadata({
      appPath,
      run: (command, args) => {
        calls.push({ command, args });
        return `${values[args[1]]}\n`;
      },
    });
    assert.deepEqual(metadata, {
      applicationId: IOS_BUNDLE_ID,
      versionName: "0.1.0",
      versionCode: 42,
    });
    assert.equal(calls.length, 3);
    assert.ok(calls.every((call) => call.command === "/usr/libexec/PlistBuddy"));
    assert.deepEqual(
      calls.map((call) => call.args[1]),
      [
        "Print :CFBundleIdentifier",
        "Print :CFBundleShortVersionString",
        "Print :CFBundleVersion",
      ],
    );
    assert.throws(
      () =>
        assertIosEmbeddedIdentity(metadata, {
          applicationId: "com.example.other",
          versionName: "0.1.0",
          versionCode: 42,
        }),
      /CFBundleIdentifier/,
    );
    assert.throws(
      () =>
        assertIosEmbeddedIdentity(metadata, {
          applicationId: IOS_BUNDLE_ID,
          versionName: "0.1.1",
          versionCode: 42,
        }),
      /CFBundleShortVersionString/,
    );
    assert.throws(
      () =>
        assertIosEmbeddedIdentity(metadata, {
          applicationId: IOS_BUNDLE_ID,
          versionName: "0.1.0",
          versionCode: 43,
        }),
      /CFBundleVersion/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("iOS export options require pinned-safe team, bundle and profile identifiers", () => {
  const plist = buildIosExportOptions({
    method: "app-store-connect",
    teamId: "ABCDE12345",
    bundleId: "com.piqiuni.sovrel.mobile",
    profile: "Sovrel App Store",
  });
  assert.match(plist, /<string>app-store-connect<\/string>/);
  assert.match(plist, /<string>ABCDE12345<\/string>/);
  assert.match(plist, /<key>com\.piqiuni\.sovrel\.mobile<\/key>/);
  assert.match(plist, /<string>Sovrel App Store<\/string>/);
  assert.throws(
    () =>
      buildIosExportOptions({
        teamId: "bad",
        bundleId: "com.piqiuni.sovrel.mobile",
        profile: "Sovrel",
      }),
    /Team ID/,
  );
  assert.throws(
    () =>
      buildIosExportOptions({
        teamId: "ABCDE12345",
        bundleId: "single",
        profile: "Sovrel",
      }),
    /bundle identifier/,
  );
  assert.throws(
    () =>
      buildIosExportOptions({
        teamId: "ABCDE12345",
        bundleId: "com.piqiuni.sovrel.mobile",
        profile: "../escape",
      }),
    /provisioning profile/,
  );
  assert.throws(
    () =>
      buildIosExportOptions({
        method: "ad-hoc",
        teamId: "ABCDE12345",
        bundleId: "com.piqiuni.sovrel.mobile",
        profile: "Sovrel",
      }),
    /Unsupported export method/,
  );
});

test("Play helpers reject malformed secrets without echoing content and pin version codes", async () => {
  const secretMarker = "TOP_SECRET_SERVICE_ACCOUNT_CONTENT";
  assert.throws(
    () => parseServiceAccountJson(`{${secretMarker}`),
    (error) => /not valid/.test(error.message) && !error.message.includes(secretMarker),
  );
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
  assert.equal(
    createServiceAccountJwt(
      { client_email: "release@example.test", private_key: privatePem },
      100,
    ).split(".").length,
    3,
  );
  assert.deepEqual(
    buildTrackRelease({
      versionCode: 12,
      status: "draft",
      releaseNotes: [{ language: "en-US", text: "Notes" }],
    }),
    {
      name: "12",
      versionCodes: ["12"],
      status: "draft",
      releaseNotes: [{ language: "en-US", text: "Notes" }],
    },
  );
  assert.throws(() => buildTrackRelease({ versionCode: "12", status: "published" }));
  assert.throws(() =>
    buildTrackRelease({
      versionCode: "12",
      status: "draft",
      releaseNotes: [{ language: "en-US", text: "x".repeat(501) }],
    }),
  );

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-play-"));
  const aab = path.join(root, "app.aab");
  fs.writeFileSync(aab, "fake-aab");
  try {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method || "GET" });
      if (String(url).includes("oauth2.googleapis.com/token")) {
        return new Response(JSON.stringify({ access_token: "token" }), { status: 200 });
      }
      if (String(url).endsWith("/edits")) {
        return new Response(JSON.stringify({ id: "edit-1" }), { status: 200 });
      }
      if (String(url).includes("uploadType=resumable")) {
        return new Response("", {
          status: 200,
          headers: { location: "https://upload.example/session" },
        });
      }
      if (String(url) === "https://upload.example/session") {
        return new Response(JSON.stringify({ versionCode: 12 }), { status: 200 });
      }
      if (String(url).includes("/tracks/internal")) {
        return new Response(JSON.stringify({ tracks: [] }), { status: 200 });
      }
      if (String(url).endsWith(":commit")) {
        return new Response(JSON.stringify({ id: "edit-1" }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    };
    const result = await uploadBundleToPlay({
      fetchImpl,
      serviceAccount: { client_email: "release@example.test", private_key: privatePem },
      packageName: "com.piqiuni.sovrel.mobile",
      aabPath: aab,
      track: "internal",
      releaseStatus: "draft",
      releaseName: "Build 12",
      expectedVersionCode: 12,
    });
    assert.equal(result.versionCode, "12");
    assert.ok(
      calls.some(
        (call) => call.method === "PUT" && call.url === "https://upload.example/session",
      ),
    );
    assert.ok(calls.at(-1).url.endsWith(":commit"));

    const mismatchCalls = [];
    await assert.rejects(
      () =>
        uploadBundleToPlay({
          fetchImpl: async (url, init = {}) => {
            mismatchCalls.push({ url: String(url), method: init.method || "GET" });
            return fetchImpl(url, init);
          },
          serviceAccount: { client_email: "release@example.test", private_key: privatePem },
          packageName: "com.piqiuni.sovrel.mobile",
          aabPath: aab,
          track: "internal",
          releaseStatus: "draft",
          releaseName: "Build 13",
          expectedVersionCode: 13,
        }),
      /does not match the release metadata/,
    );
    assert.equal(mismatchCalls.some((call) => call.url.endsWith(":commit")), false);
    assert.equal(mismatchCalls.at(-1).method, "DELETE");

    const receipt = path.join(root, "receipt.json");
    writePlaySubmissionReceipt(receipt, {
      packageName: "com.piqiuni.sovrel.mobile",
      track: "internal",
      releaseStatus: "draft",
      versionCode: "12",
      submittedAt: "2026-12-23T00:00:00.000Z",
    });
    const receiptText = fs.readFileSync(receipt, "utf8");
    assert.match(receiptText, /"submitted": true/);
    assert.match(receiptText, /"storeProcessingVerified": false/);
    assert.equal(receiptText.includes("TOP_SECRET"), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
