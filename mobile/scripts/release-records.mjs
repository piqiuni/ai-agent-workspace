export const CANDIDATE_RECORD_SCHEMA_VERSION = "sovrel-mobile-candidate-v1";
export const ROLLBACK_PLAN_SCHEMA_VERSION = "sovrel-mobile-rollback-v1";

export function buildExternalGates({
  dryRun,
  platforms,
  publishAndroidPlay,
  publishIosTestflight,
}) {
  const gates = [];
  if (dryRun) {
    gates.push({
      platform: "android",
      stage: "signed-apk-aab",
      status: "external-required",
      storeSubmission: false,
      requiredEnvironment:
        "workflow_dispatch with dry_run=false, android-release-signing environment, Android upload keystore secrets, and ANDROID_EXPECTED_UPLOAD_CERT_SHA256",
    });
    if (!platforms.includes("ios")) {
      gates.push({
        platform: "ios",
        stage: "unsigned-simulator-build",
        status: "not-run",
        storeSubmission: false,
        requiredEnvironment: "macOS runner with Xcode, CocoaPods, and Rust Apple targets",
      });
    }
    gates.push({
      platform: "ios",
      stage: "signed-ipa-testflight",
      status: "external-required",
      storeSubmission: false,
      requiredEnvironment:
        "macOS runner, ios-release-signing environment, Apple Distribution certificate, App Store provisioning profile, IOS_TEAM_ID, and IOS_EXPECTED_SIGNING_CERT_SHA256",
    });
  }
  if (!dryRun && !publishAndroidPlay) {
    gates.push({
      platform: "android",
      stage: "google-play-submission",
      status: "not-requested",
      storeSubmission: false,
      requiredEnvironment: "publish_android_play=true and protected google-play environment approval",
    });
  }
  if (!dryRun && !publishIosTestflight) {
    gates.push({
      platform: "ios",
      stage: "testflight-submission",
      status: "not-requested",
      storeSubmission: false,
      requiredEnvironment:
        "publish_ios_testflight=true, App Store Connect API key, and protected app-store-connect environment approval",
    });
  }
  return gates;
}

export function buildRollbackPlan({
  buildNumber,
  previousBuildNumber,
  minimumCompatibleBuildNumber,
  dryRun,
  lineage,
  lineageBaseline,
  directApk,
}) {
  const replacementBuildNumber = buildNumber + 1;
  return {
    schemaVersion: ROLLBACK_PLAN_SCHEMA_VERSION,
    policy: {
      forwardOnlyVersioning: true,
      allowCodeDowngrade: false,
      canReuseBuildNumber: false,
      minimumCompatibleBuildNumber,
      minimumReplacementBuildNumber: replacementBuildNumber,
    },
    previousBuildNumber,
    minimumCompatibleBuildNumber,
    currentBuildNumber: buildNumber,
    previousRelease: {
      version: lineageBaseline.lastReleasedVersion,
      buildNumber: lineageBaseline.lastReleasedBuildNumber,
      minimumCompatibleBuildNumber: lineageBaseline.minimumCompatibleBuildNumber,
      lastDirectApk: lineageBaseline.lastDirectApk,
    },
    archive: {
      workflowArtifactRetentionDays: 90,
      lastKnownGoodDirectApk: lineageBaseline.lastDirectApk,
      currentDirectApk: directApk
        ? { fileName: directApk.fileName, sha256: directApk.sha256 }
        : null,
      storeManagedArtifacts: true,
    },
    android: {
      lineage: dryRun ? "unsigned-test-candidate" : "verified-upload-certificate",
      uploadCertificateSha256: lineage.android.uploadCertificateSha256,
      steps: dryRun
        ? [
            "Do not distribute this unsigned test candidate.",
            "Discard the test artifacts before creating a signed release candidate.",
          ]
        : [
            "Halt the affected Google Play track release instead of deleting it silently.",
            `Publish a higher versionCode (at least ${replacementBuildNumber}) signed by the same upload lineage.`,
            "Do not reuse a consumed versionCode or bypass upload certificate verification.",
            "Direct APK fallback requires explicit user backup and uninstall when the Android signing lineage or downgrade policy forbids upgrade.",
          ],
    },
    ios: {
      lineage: dryRun ? "unsigned-simulator" : "verified-distribution-certificate",
      distributionCertificateSha256: lineage.ios.distributionCertificateSha256,
      steps: dryRun
        ? [
            "Do not treat the simulator archive as a signed IPA or TestFlight submission.",
            "Build a signed IPA only on macOS with the required Apple signing materials.",
            "Upload to TestFlight only after explicit approval and successful App Store Connect validation.",
          ]
        : [
            "Stop phased release or remove the affected build from external testing in App Store Connect.",
            `Submit a higher CFBundleVersion (at least ${replacementBuildNumber}) with the same Team ID and Bundle ID.`,
            "Keep encrypted local-data migrations forward compatible; do not ask users to downgrade installed builds.",
            "Rotate any revoked certificate or API key before publishing a replacement candidate.",
          ],
    },
  };
}

export function renderRollbackMarkdown({ appVersion, buildNumber, channel, releaseId, rollback }) {
  const renderSteps = (steps) => steps.map((step, index) => `${index + 1}. ${step}`).join("\n");
  const lastDirectApk = rollback.archive.lastKnownGoodDirectApk;
  return `# Sovrel Mobile Rollback Plan

- Release: ${appVersion} (${buildNumber})
- Channel: ${channel}
- Release ID: ${releaseId}
- Previous build: ${rollback.previousBuildNumber}
- Minimum compatible build: ${rollback.minimumCompatibleBuildNumber}
- Forward-only versioning: ${rollback.policy.forwardOnlyVersioning}
- Minimum replacement build: ${rollback.policy.minimumReplacementBuildNumber}
- Workflow artifact retention: ${rollback.archive.workflowArtifactRetentionDays} days
- Last known-good direct APK: ${
    lastDirectApk
      ? `${lastDirectApk.fileName} (SHA-256 ${lastDirectApk.sha256})`
      : "not recorded"
  }

## Android

Lineage: \`${rollback.android.lineage}\`

${renderSteps(rollback.android.steps)}

## iOS

Lineage: \`${rollback.ios.lineage}\`

${renderSteps(rollback.ios.steps)}

Store processing and phased-release state must be verified directly in Google Play Console and App Store Connect. This plan never submits, deletes, or downgrades a store release automatically.
`;
}

export function buildCandidateRecord({ manifest, publishAndroidPlay, publishIosTestflight }) {
  return {
    schemaVersion: CANDIDATE_RECORD_SCHEMA_VERSION,
    releaseId: manifest.releaseId,
    product: manifest.product,
    appVersion: manifest.appVersion,
    buildNumber: manifest.buildNumber,
    previousBuildNumber: manifest.previousBuildNumber,
    channel: manifest.channel,
    sourceCommit: manifest.sourceCommit,
    dryRun: manifest.dryRun,
    candidateStatus: manifest.candidateStatus,
    submission: {
      performed: false,
      state: "not-submitted",
      googlePlayRequested: Boolean(publishAndroidPlay),
      testFlightRequested: Boolean(publishIosTestflight),
      approvalGates: [
        ...(publishAndroidPlay ? ["google-play"] : []),
        ...(publishIosTestflight ? ["app-store-connect"] : []),
      ],
    },
    platforms: manifest.platforms,
    artifacts: manifest.artifacts.map(
      ({
        fileName,
        platform,
        format,
        signatureStatus,
        certificateSha256,
        applicationId,
        versionName,
        versionCode,
        teamId,
        provisioningProfileUuid,
        provisioningProfileSpecifier,
        provisioningProfileExpiresAt,
        sizeBytes,
        sha256,
      }) => ({
        fileName,
        platform,
        format,
        signatureStatus,
        certificateSha256,
        applicationId,
        versionName,
        versionCode,
        teamId,
        provisioningProfileUuid,
        provisioningProfileSpecifier,
        provisioningProfileExpiresAt,
        sizeBytes,
        sha256,
      }),
    ),
    signingLineage: manifest.signingLineage,
    externalGates: manifest.externalGates,
    manifestFile: "mobile-release-manifest.json",
    checksumsFile: "SHA256SUMS.txt",
    rollbackPlanFile: "rollback-plan.json",
    rollbackGuideFile: "ROLLBACK.md",
  };
}
