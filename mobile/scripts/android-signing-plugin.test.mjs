import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

import { mobileRoot } from "./release-test-fixtures.mjs";

const require = createRequire(import.meta.url);
const releaseSigning = require("../plugins/withAndroidReleaseSigning.js");

function realExpoTemplate() {
  const archive = path.join(mobileRoot, "node_modules", "expo", "template.tgz");
  assert.equal(fs.existsSync(archive), true, "Expo template archive is missing");
  return execFileSync("tar", ["-xOf", archive, "package/android/app/build.gradle"], {
    encoding: "utf8",
  });
}

test("Android signing plugin replaces the real Expo release debug fallback and fails closed", () => {
  const template = realExpoTemplate();
  assert.match(template, /signingConfigs\s*\{[\s\S]*debug\s*\{/);
  assert.match(
    template,
    /buildTypes\s*\{[\s\S]*release\s*\{[\s\S]*signingConfig\s+signingConfigs\.debug/,
  );
  const patched = releaseSigning.patchAppBuildGradle(template);
  assert.match(patched, /def sovrelReleaseSigningReady = project\.hasProperty\("SOVREL_UPLOAD_STORE_FILE"\)/);
  assert.match(patched, /if \(sovrelReleaseSigningReady\) \{\s+signingConfig signingConfigs\.release/);
  assert.match(
    patched,
    /if \(\(task\.name == "assembleRelease" \|\| task\.name == "bundleRelease"\) && !sovrelReleaseSigningReady && !sovrelAllowUnsignedRelease\)/,
  );
  assert.match(
    patched,
    /throw new GradleException\("Release signing properties are required; set SOVREL_ALLOW_UNSIGNED_RELEASE=true only for an explicitly unsigned test candidate"\)/,
  );
  assert.doesNotMatch(
    patched,
    /sovrelReleaseSigningReady \? signingConfigs\.release : signingConfigs\.debug/,
  );

  const buildTypes = patched.slice(patched.indexOf("buildTypes {"));
  const release = buildTypes.slice(buildTypes.indexOf("release {"));
  const releaseSigningConfig = release.slice(0, release.indexOf("minifyEnabled"));
  assert.match(releaseSigningConfig, /signingConfig signingConfigs\.release/);
  assert.doesNotMatch(releaseSigningConfig, /signingConfigs\.debug/);
  const debug = buildTypes.slice(buildTypes.indexOf("debug {"), buildTypes.indexOf("release {"));
  assert.match(debug, /signingConfig signingConfigs\.debug/);
  assert.equal((patched.match(/signingConfig signingConfigs\.release/g) ?? []).length, 1);
  assert.equal((patched.match(/signingConfig signingConfigs\.debug/g) ?? []).length, 1);

  const releasedConfig = patched.slice(
    patched.indexOf("signingConfigs {"),
    patched.indexOf("debug {", patched.indexOf("signingConfigs {")),
  );
  assert.match(releasedConfig, /storePassword project\.findProperty\("SOVREL_UPLOAD_STORE_PASSWORD"\)\.toString\(\)/);
  assert.match(releasedConfig, /keyPassword project\.findProperty\("SOVREL_UPLOAD_KEY_PASSWORD"\)\.toString\(\)/);
  assert.doesNotMatch(releasedConfig, /storePassword\s+["']/);
  assert.match(patched, /storeFile file\(project\.findProperty\("SOVREL_UPLOAD_STORE_FILE"\)\.toString\(\)\)/);
  assert.equal(releaseSigning.patchAppBuildGradle(patched), patched);
});
