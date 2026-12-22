import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { LINEAGE_SCHEMA_VERSION, validateReleaseLineage } from "./release-lineage.mjs";
import {
  assertNoSecretsInRunBlocks,
  assertSecretExpressionsAreStepEnv,
  here,
  IOS_TEAM_ID,
  repoRoot,
  releasedLineage,
  workflowJobs,
} from "./release-test-fixtures.mjs";

function readWorkflow(name) {
  return fs.readFileSync(path.join(repoRoot, ".github/workflows", name), "utf8");
}

test("mobile CI runs all quality gates without secrets while dry-run workflows stay secret-free", () => {
  const ci = readWorkflow("mobile-ci.yml");
  assert.match(ci, /npm run typecheck/);
  assert.match(ci, /npm test/);
  assert.match(ci, /npm run test:release/);
  assert.match(ci, /npm run check:lines/);
  assert.match(ci, /npm run check:i18n/);
  assert.match(ci, /expo export --platform android/);
  assert.match(ci, /expo export --platform ios/);
  assert.match(ci, /release-metadata\.mjs --build-number "\$\{\{ github\.run_number \}\}" --preview true/);
  assert.equal(ci.includes("${{ secrets."), false);

  for (const name of ["mobile-android-dry.yml", "mobile-ios-dry.yml"]) {
    const source = readWorkflow(name);
    assert.equal(source.includes("${{ secrets."), false, `${name} must not reference secrets`);
    assert.equal(
      /^\s+environment:/m.test(source),
      false,
      `${name} must not require an approval environment`,
    );
    assert.match(source, /retention-days: 90/);
    assertNoSecretsInRunBlocks(name, source);
  }

  const androidDry = readWorkflow("mobile-android-dry.yml");
  assert.match(androidDry, /cargo install cargo-ndk --locked --version "\$CARGO_NDK_VERSION"/);
  assert.match(androidDry, /"ndk;\$\{ANDROID_NDK_VERSION\}"/);
  assert.match(androidDry, /BUNDLETOOL_VERSION: "1\.18\.3"/);
  assert.match(androidDry, /echo "\$\{BUNDLETOOL_SHA256\}  \$\{BUNDLETOOL_JAR\}" \| sha256sum --check --status/);
  assert.match(androidDry, /ORG_GRADLE_PROJECT_SOVREL_ALLOW_UNSIGNED_RELEASE: "true"/);
  assert.match(androidDry, /verify-android-artifacts\.mjs[\s\S]*--unsigned/);
  assert.match(androidDry, /--bundletool "\$RUNNER_TEMP\/bundletool-all-\$\{BUNDLETOOL_VERSION\}\.jar"/);
  assert.match(androidDry, /--expected-version "\$SOVREL_MOBILE_VERSION"/);
  assert.match(androidDry, /--expected-build-number "\$SOVREL_MOBILE_BUILD_NUMBER"/);
  assert.match(androidDry, /--expected-package "\$PACKAGE_NAME"/);
  assert.match(androidDry, /--application-id "\$APP_ID" --version-name "\$VERSION_NAME" --version-code "\$VERSION_CODE"/);
  assert.match(androidDry, /signature-status unsigned-dry-run/);
  assert.equal(androidDry.includes("keytool -genkeypair"), false);
  assert.equal(androidDry.includes("ephemeral-test-only"), false);

  const iosDry = readWorkflow("mobile-ios-dry.yml");
  assert.match(iosDry, /aarch64-apple-ios,aarch64-apple-ios-sim,x86_64-apple-ios/);
  assert.match(iosDry, /CODE_SIGNING_ALLOWED=NO/);
  assert.match(iosDry, /verify-ios-artifacts\.mjs[\s\S]*--app "\$APP"/);
  assert.match(iosDry, /--expected-version "\$SOVREL_MOBILE_VERSION"/);
  assert.match(iosDry, /--application-id "\$APP_ID" --version-name "\$VERSION_NAME" --version-code "\$VERSION_CODE"/);
  assert.match(iosDry, /signature-status unsigned-simulator/);
  assert.equal(iosDry.includes("altool"), false);
});

test("signed release jobs pin identities, protect environments and separate credentials", () => {
  const source = readWorkflow("mobile-release.yml");
  assert.ok(source.split(/\r?\n/).length <= 800, "mobile-release.yml must stay within 800 lines");
  assert.equal(source.includes("\t"), false);
  assert.match(source, /on:\s*\n\s*workflow_dispatch:/);
  assert.equal(/pull_request_target|^\s*pull_request:/m.test(source), false);
  assertNoSecretsInRunBlocks("mobile-release.yml", source);
  assertSecretExpressionsAreStepEnv("mobile-release.yml", source);
  assert.equal(source.includes("$GITHUB_ENV"), false);
  assert.equal(source.includes("ephemeral-test-only"), false);
  assert.equal(source.includes("--allow-unsigned"), false);
  assert.equal(source.includes("--preview"), false);

  const jobs = workflowJobs(source);
  for (const [name, block] of jobs) {
    if (block.includes("${{ secrets.")) {
      assert.match(
        block,
        /^\s+environment:\s*[A-Za-z0-9_-]+\s*$/m,
        `${name} must gate secret access with a protected GitHub Environment`,
      );
    }
  }
  const android = jobs.get("android-release");
  assert.ok(android, "android-release job must exist");
  assert.match(android, /environment: android-release-signing/);
  assert.match(
    android,
    /ANDROID_EXPECTED_UPLOAD_CERT_SHA256: \$\{\{ vars\.ANDROID_EXPECTED_UPLOAD_CERT_SHA256 \}\}/,
  );
  assert.match(android, /"ndk;\$\{ANDROID_NDK_VERSION\}"/);
  assert.match(android, /cargo install cargo-ndk --locked --version "\$CARGO_NDK_VERSION"/);
  assert.match(android, /BUNDLETOOL_VERSION: "1\.18\.3"/);
  assert.match(android, /BUNDLETOOL_SHA256: "a099cfa1543f55593bc2ed16a70a7c67fe54b1747bb7301f37fdfd6d91028e29"/);
  assert.match(android, /sha256sum --check --status/);
  assert.match(android, /npm run check:native-security/);
  for (const secret of [
    "ANDROID_UPLOAD_KEYSTORE_BASE64",
    "ANDROID_UPLOAD_STORE_PASSWORD",
    "ANDROID_UPLOAD_KEY_ALIAS",
    "ANDROID_UPLOAD_KEY_PASSWORD",
  ]) {
    assert.match(android, new RegExp(`secrets\\.${secret}`));
  }
  for (const property of ["STORE_FILE", "STORE_PASSWORD", "KEY_ALIAS", "KEY_PASSWORD"]) {
    assert.match(android, new RegExp(`ORG_GRADLE_PROJECT_SOVREL_UPLOAD_${property}`));
  }
  assert.match(
    android,
    /keytool -list -keystore "\$KEYSTORE" -storepass:env ANDROID_UPLOAD_STORE_PASSWORD/,
  );
  assert.match(android, /unset ANDROID_UPLOAD_KEYSTORE_BASE64 ANDROID_UPLOAD_STORE_PASSWORD/);
  assert.match(android, /trap cleanup EXIT/);
  assert.match(android, /--expected-sha256 "\$ANDROID_EXPECTED_UPLOAD_CERT_SHA256"/);
  assert.match(android, /--bundletool "\$RUNNER_TEMP\/bundletool-all-\$\{BUNDLETOOL_VERSION\}\.jar"/);
  assert.match(android, /--expected-package "\$PACKAGE_NAME"/);
  assert.match(android, /--application-id "\$APP_ID" --version-name "\$VERSION_NAME" --version-code "\$VERSION_CODE"/);
  assert.match(android, /--signature-status verified --certificate-sha256 "\$CERT_SHA"/);
  assert.match(android, /retention-days: 90/);
  assert.equal(android.includes("signingConfigs.debug"), false);

  const ios = jobs.get("ios-release");
  assert.ok(ios, "ios-release job must exist");
  assert.match(ios, /environment: ios-release-signing/);
  assert.match(
    ios,
    /IOS_EXPECTED_SIGNING_CERT_SHA256: \$\{\{ vars\.IOS_EXPECTED_SIGNING_CERT_SHA256 \}\}/,
  );
  assert.match(ios, /aarch64-apple-ios,aarch64-apple-ios-sim,x86_64-apple-ios/);
  assert.match(ios, /npm run check:native-security/);
  assert.match(ios, /security cms -D -i "\$PROFILE"/);
  assert.match(ios, /Provisioning profile Team ID mismatch/);
  assert.match(ios, /Provisioning profile bundle ID mismatch/);
  assert.match(ios, /PlistBuddy -c 'Print :UUID'/);
  assert.match(ios, /PlistBuddy -c 'Print :ExpirationDate'/);
  assert.match(ios, /Provisioning profile is expired/);
  assert.match(ios, /get-task-allow/);
  assert.match(ios, /verify-ios-artifacts\.mjs --app "\$APP"/);
  assert.match(ios, /codesign --verify --deep --strict "\$APP"/);
  assert.match(ios, /codesign -d --extract-certificates="\$CERT_PREFIX" "\$APP"/);
  assert.match(ios, /ACTUAL_CERT_SHA.*EXPECTED_CERT_SHA/);
  assert.match(ios, /signature-status verified --certificate-sha256 "\$ACTUAL_CERT_SHA"/);
  assert.match(ios, /--profile-uuid "\$PROFILE_UUID"/);
  assert.match(ios, /--profile-specifier "\$PROFILE_SPECIFIER"/);
  assert.match(ios, /--profile-expires-at "\$PROFILE_EXPIRES_AT"/);
  assert.match(ios, /security delete-keychain "\$KEYCHAIN"/);
  assert.match(
    ios,
    /rm -rf "\$KEYCHAIN" "\$P12" "\$PROFILE" "\$PROFILE_PLIST" "\$PROFILE_INSTALLED"/,
  );
  const unsetSecretsIndex = ios.indexOf("unset IOS_DISTRIBUTION_CERTIFICATE_P12_BASE64 IOS_CERTIFICATE_PASSWORD");
  const xcodeIndex = ios.indexOf("xcodebuild -workspace");
  assert.ok(unsetSecretsIndex >= 0 && xcodeIndex >= 0 && unsetSecretsIndex < xcodeIndex);
  const trapIndex = ios.indexOf("trap cleanup EXIT");
  const decodeP12Index = ios.indexOf('> "$P12"');
  assert.ok(trapIndex >= 0 && decodeP12Index >= 0 && trapIndex < decodeP12Index);
  assert.match(ios, /unset IOS_PROVISIONING_PROFILE_BASE64 IOS_TEAM_ID IOS_PROVISIONING_PROFILE_SPECIFIER/);
  assert.match(ios, /unset IOS_CODE_SIGN_IDENTITY IOS_EXPECTED_SIGNING_CERT_SHA256/);
  assert.match(ios, /unset CERTIFICATE_PASSWORD/);
  assert.match(ios, /IOS_REDACT_TEAM_ID="\$TEAM_ID"/);
  assert.match(ios, /--env IOS_REDACT_TEAM_ID/);
  assert.doesNotMatch(ios, /redact-log\.mjs --env IOS_(?:TEAM_ID|PROVISIONING_PROFILE_SPECIFIER|CODE_SIGN_IDENTITY)/);
  assert.match(ios, /retention-days: 90/);

  assert.match(source, /uses: \.\/\.github\/workflows\/mobile-android-dry\.yml/);
  assert.match(source, /uses: \.\/\.github\/workflows\/mobile-ios-dry\.yml/);
  assert.match(
    source,
    /needs: \[preflight, android-dry-run, android-release, ios-dry-run, ios-release\]/,
  );

  const androidUpload = jobs.get("android-upload");
  assert.ok(androidUpload, "android-upload job must exist");
  assert.match(androidUpload, /environment: google-play/);
  assert.match(androidUpload, /if: \$\{\{ inputs\.publish_android_play && !inputs\.dry_run \}\}/);
  assert.match(androidUpload, /--require-release/);
  assert.match(
    androidUpload,
    /--expected-certificate-sha256 "\$ANDROID_EXPECTED_UPLOAD_CERT_SHA256"/,
  );
  assert.match(androidUpload, /--expected-version "\$RELEASE_VERSION"/);
  assert.match(androidUpload, /--expected-build-number "\$RELEASE_BUILD_NUMBER"/);
  assert.match(androidUpload, /app\.expo\.android\.package/);
  assert.match(androidUpload, /GOOGLE_PLAY_EXPECTED_VERSION_CODE="\$RELEASE_BUILD_NUMBER"/);
  assert.match(androidUpload, /GOOGLE_PLAY_UPLOAD_RECEIPT="\$RECEIPT"/);
  assert.match(androidUpload, /unset GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64/);

  const iosUpload = jobs.get("ios-upload");
  assert.ok(iosUpload, "ios-upload job must exist");
  assert.match(iosUpload, /environment: app-store-connect/);
  assert.match(iosUpload, /if: \$\{\{ inputs\.publish_ios_testflight && !inputs\.dry_run \}\}/);
  assert.match(iosUpload, /--require-release/);
  assert.match(
    iosUpload,
    /--expected-certificate-sha256 "\$EXPECTED_CERT_SHA"/,
  );
  assert.match(iosUpload, /EXPECTED_CERT_SHA="\$IOS_EXPECTED_SIGNING_CERT_SHA256"/);
  assert.match(iosUpload, /--expected-version "\$RELEASE_VERSION"/);
  assert.match(iosUpload, /--expected-build-number "\$RELEASE_BUILD_NUMBER"/);
  assert.match(iosUpload, /unset APP_STORE_CONNECT_ISSUER_ID APP_STORE_CONNECT_KEY_ID APP_STORE_CONNECT_PRIVATE_KEY_BASE64/);
  const unsetUploadIndex = iosUpload.indexOf("unset APP_STORE_CONNECT_ISSUER_ID");
  const altoolIndex = iosUpload.indexOf("xcrun altool");
  assert.ok(unsetUploadIndex >= 0 && altoolIndex >= 0 && unsetUploadIndex < altoolIndex);
  assert.match(iosUpload, /unset PRIVATE_KEY_BASE64/);
  assert.match(iosUpload, /IOS_UPLOAD_REDACT_ISSUER_ID="\$API_ISSUER"/);
  assert.match(iosUpload, /--env IOS_UPLOAD_REDACT_ISSUER_ID/);
  assert.match(iosUpload, /storeProcessingVerified:false/);
});

test("release documentation and ledger describe exact external signing and rollback gates", () => {
  const ledger = JSON.parse(fs.readFileSync(path.join(here, "release-lineage.json"), "utf8"));
  const normalizedLedger = validateReleaseLineage(ledger);
  assert.equal(normalizedLedger.schemaVersion, LINEAGE_SCHEMA_VERSION);
  assert.ok(normalizedLedger.minimumCompatibleBuildNumber <= normalizedLedger.lastReleasedBuildNumber);
  const advanced = releasedLineage();
  assert.ok(advanced.lastReleasedBuildNumber > 0);
  assert.equal(advanced.iosTeamId, IOS_TEAM_ID);
  assert.equal(validateReleaseLineage(advanced).lastReleasedBuildNumber, advanced.lastReleasedBuildNumber);
  const docs = fs.readFileSync(path.join(repoRoot, "docs/mobile/release.md"), "utf8");
  for (const token of [
    "dry_run=true",
    "dry_run=false",
    "previous_build_number",
    "ANDROID_EXPECTED_UPLOAD_CERT_SHA256",
    "IOS_EXPECTED_SIGNING_CERT_SHA256",
    "android-release-signing",
    "ios-release-signing",
    "release-lineage.json",
    "candidate-record.json",
    "rollback-plan.json",
    "unsigned-dry-run",
    "preview",
    "bundletool",
    "PlistBuddy",
    "iosTeamId",
    "90",
  ]) {
    assert.ok(docs.includes(token), `release documentation missing ${token}`);
  }
});

test("log redaction removes configured credential values before output", () => {
  const secret = "SIGNING_VALUE_417_DO_NOT_PRINT";
  const output = execFileSync(
    process.execPath,
    [path.join(here, "redact-log.mjs"), "--env", "RELEASE_REDACTION_TEST"],
    {
      input: `archive failed for ${secret} at team ${secret}\n`,
      env: { ...process.env, RELEASE_REDACTION_TEST: secret },
      encoding: "utf8",
    },
  );
  assert.equal(output, "archive failed for [REDACTED] at team [REDACTED]\n");
  assert.equal(output.includes(secret), false);
});
