import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { validateReleaseLineage } from "./release-lineage.mjs";
import {
  assertNoSecretsInRunBlocks,
  assertSecretExpressionsAreStepEnv,
  here,
  repoRoot,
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
  assert.match(androidDry, /ORG_GRADLE_PROJECT_SOVREL_ALLOW_UNSIGNED_RELEASE: "true"/);
  assert.match(androidDry, /verify-android-artifacts\.mjs[\s\S]*--unsigned/);
  assert.match(androidDry, /signature-status unsigned-dry-run/);
  assert.equal(androidDry.includes("keytool -genkeypair"), false);
  assert.equal(androidDry.includes("ephemeral-test-only"), false);

  const iosDry = readWorkflow("mobile-ios-dry.yml");
  assert.match(iosDry, /aarch64-apple-ios,aarch64-apple-ios-sim,x86_64-apple-ios/);
  assert.match(iosDry, /CODE_SIGNING_ALLOWED=NO/);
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
  assert.match(ios, /get-task-allow/);
  assert.match(ios, /codesign --verify --deep --strict "\$APP"/);
  assert.match(ios, /codesign -d --extract-certificates="\$CERT_PREFIX" "\$APP"/);
  assert.match(ios, /ACTUAL_CERT_SHA.*EXPECTED_CERT_SHA/);
  assert.match(ios, /signature-status verified --certificate-sha256 "\$ACTUAL_CERT_SHA"/);
  assert.match(ios, /security delete-keychain "\$KEYCHAIN"/);
  assert.match(ios, /redact-log\.mjs --env IOS_TEAM_ID/);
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

  const iosUpload = jobs.get("ios-upload");
  assert.ok(iosUpload, "ios-upload job must exist");
  assert.match(iosUpload, /environment: app-store-connect/);
  assert.match(iosUpload, /if: \$\{\{ inputs\.publish_ios_testflight && !inputs\.dry_run \}\}/);
  assert.match(iosUpload, /--require-release/);
  assert.match(
    iosUpload,
    /--expected-certificate-sha256 "\$IOS_EXPECTED_SIGNING_CERT_SHA256"/,
  );
  assert.match(iosUpload, /--expected-version "\$RELEASE_VERSION"/);
  assert.match(iosUpload, /--expected-build-number "\$RELEASE_BUILD_NUMBER"/);
  assert.match(iosUpload, /redact-log\.mjs --env APP_STORE_CONNECT_ISSUER_ID/);
  assert.match(iosUpload, /storeProcessingVerified:false/);
});

test("release documentation and ledger describe exact external signing and rollback gates", () => {
  const ledger = JSON.parse(fs.readFileSync(path.join(here, "release-lineage.json"), "utf8"));
  assert.equal(validateReleaseLineage(ledger).lastReleasedBuildNumber, 0);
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
