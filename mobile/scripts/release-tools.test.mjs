import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { resolveReleaseMetadata } from "./release-metadata.mjs";
import { buildMobileManifest, classifyMobileArtifact, verifyFileAgainstManifest } from "./generate-mobile-manifest.mjs";
import {
  normalizeCertificateSha256,
  parseApksignerCertificates,
  parseKeytoolCertificates,
} from "./verify-android-artifacts.mjs";
import { buildTrackRelease, createServiceAccountJwt, uploadBundleToPlay } from "./google-play-upload.mjs";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(here, "..");
const releaseSigning = require("../plugins/withAndroidReleaseSigning.js");

const pkg = JSON.parse(fs.readFileSync(path.join(mobileRoot, "package.json"), "utf8"));
const app = JSON.parse(fs.readFileSync(path.join(mobileRoot, "app.json"), "utf8"));

test("release metadata requires one SemVer and one positive build number", () => {
  assert.deepEqual(
    resolveReleaseMetadata({ packageJson: pkg, appJson: app, buildNumberInput: "42", channelInput: "internal" }),
    { version: pkg.version, buildNumber: 42, channel: "internal", sourceCommit: "" },
  );
  assert.throws(() => resolveReleaseMetadata({ packageJson: pkg, appJson: app, versionInput: "9.9.9" }));
  assert.throws(() => resolveReleaseMetadata({ packageJson: pkg, appJson: app, buildNumberInput: "0" }));
  assert.throws(() =>
    resolveReleaseMetadata({
      packageJson: pkg,
      appJson: { ...app, expo: { ...app.expo, version: "9.9.9" } },
    }),
  );
});

test("Android signing plugin injects conditional release credentials without literals", () => {
  const sample = `android {\n    signingConfigs {\n        debug { storeFile file('debug.keystore') }\n    }\n    buildTypes {\n        release {\n            signingConfig signingConfigs.debug\n        }\n    }\n}\n`;
  const patched = releaseSigning.patchAppBuildGradle(sample);
  assert.match(patched, /SOVREL_UPLOAD_STORE_FILE/);
  assert.match(patched, /sovrelReleaseSigningReady \? signingConfigs\.release : signingConfigs\.debug/);
  assert.doesNotMatch(patched, /storePassword\s+["']/);
  assert.equal(releaseSigning.patchAppBuildGradle(patched), patched);
});

test("artifact manifest is sorted, hashed and safe", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-mobile-release-"));
  try {
    const artifacts = path.join(root, "artifacts");
    const metadata = path.join(root, "metadata");
    fs.mkdirSync(artifacts);
    fs.mkdirSync(metadata);
    fs.writeFileSync(path.join(artifacts, "Sovrel.apk"), "apk");
    fs.writeFileSync(path.join(artifacts, "Sovrel.aab"), "aab");
    fs.writeFileSync(
      path.join(metadata, "apk.json"),
      JSON.stringify({
        fileName: "Sovrel.apk",
        platform: "android",
        format: "apk",
        distributionChannel: "direct",
        signatureStatus: "verified",
        certificateSha256: "a".repeat(64),
      }),
    );
    fs.writeFileSync(
      path.join(metadata, "aab.json"),
      JSON.stringify({
        fileName: "Sovrel.aab",
        platform: "android",
        format: "aab",
        distributionChannel: "google-play",
        signatureStatus: "verified",
        certificateSha256: "a".repeat(64),
      }),
    );
    const { manifest, checksums } = buildMobileManifest({
      artifactDir: artifacts,
      metadataDir: metadata,
      version: "0.1.0",
      buildNumber: 12,
      channel: "internal",
      sourceCommit: "abc1234",
      generatedAt: "2026-12-20T00:00:00.000Z",
      dryRun: true,
    });
    assert.deepEqual(manifest.artifacts.map((entry) => entry.fileName), ["Sovrel.aab", "Sovrel.apk"]);
    assert.equal(manifest.dryRun, true);
    assert.match(checksums, /^[0-9a-f]{64}  Sovrel\.aab/);
    assert.equal(verifyFileAgainstManifest(manifest, path.join(artifacts, "Sovrel.apk")).format, "apk");
    assert.throws(() => classifyMobileArtifact("../escape.apk"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Android signature parsers normalize and reject ambiguous signers", () => {
  const hex = "AB".repeat(32);
  const colon = hex.match(/../g).join(":");
  assert.equal(normalizeCertificateSha256(colon), hex.toLowerCase());
  assert.equal(
    parseApksignerCertificates(`Signer #1 certificate SHA-256 digest: ${colon}\n`),
    hex.toLowerCase(),
  );
  assert.equal(parseKeytoolCertificates(`Certificate fingerprints:\n SHA256: ${colon}\n`), hex.toLowerCase());
  assert.throws(() =>
    parseApksignerCertificates(
      `Signer #1 certificate SHA-256 digest: ${colon}\nSigner #2 certificate SHA-256 digest: ${colon}\n`,
    ),
  );
});

test("Play release payload rejects unsupported mode and keeps notes bounded", () => {
  assert.deepEqual(
    buildTrackRelease({ versionCode: 12, status: "draft", releaseNotes: [{ language: "en-US", text: "Notes" }] }),
    { name: "12", versionCodes: ["12"], status: "draft", releaseNotes: [{ language: "en-US", text: "Notes" }] },
  );
  assert.throws(() => buildTrackRelease({ versionCode: "12", status: "published" }));
  assert.throws(() => buildTrackRelease({ versionCode: "12", status: "draft", releaseNotes: [{ language: "en-US", text: "x".repeat(501) }] }));
});

test("Play upload uses resumable upload and only commits after track update", async () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
  assert.equal(createServiceAccountJwt({ client_email: "release@example.test", private_key: privatePem }, 100).split(".").length, 3);
  const aab = path.join(os.tmpdir(), `sovrel-${process.pid}.aab`);
  fs.writeFileSync(aab, "fake-aab");
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET" });
    if (String(url).includes("oauth2.googleapis.com/token")) {
      return new Response(JSON.stringify({ access_token: "token" }), { status: 200 });
    }
    if (String(url).endsWith("/edits")) return new Response(JSON.stringify({ id: "edit-1" }), { status: 200 });
    if (String(url).includes("uploadType=resumable")) {
      return new Response("", { status: 200, headers: { location: "https://upload.example/session" } });
    }
    if (String(url) === "https://upload.example/session") {
      return new Response(JSON.stringify({ versionCode: 12 }), { status: 200 });
    }
    if (String(url).includes("/tracks/internal")) return new Response(JSON.stringify({ tracks: [] }), { status: 200 });
    if (String(url).endsWith(":commit")) return new Response(JSON.stringify({ id: "edit-1" }), { status: 200 });
    return new Response("{}", { status: 200 });
  };
  try {
    const result = await uploadBundleToPlay({
      fetchImpl,
      serviceAccount: { client_email: "release@example.test", private_key: privatePem },
      packageName: "com.piqiuni.sovrel.mobile",
      aabPath: aab,
      track: "internal",
      releaseStatus: "draft",
      releaseName: "Build 12",
    });
    assert.equal(result.versionCode, "12");
    assert.ok(calls.some((call) => call.method === "PUT" && call.url === "https://upload.example/session"));
    assert.ok(calls.at(-1).url.endsWith(":commit"));
  } finally {
    fs.rmSync(aab, { force: true });
  }
});

test("release workflow keeps store uploads manual and never interpolates secrets in run blocks", () => {
  const workflow = fs.readFileSync(
    path.resolve(mobileRoot, "../.github/workflows/mobile-release.yml"),
    "utf8",
  );
  assert.match(workflow, /on:\s*\n\s*workflow_dispatch:/);
  assert.match(workflow, /environment: app-store-connect/);
  assert.match(workflow, /environment: google-play/);
  assert.match(workflow, /!inputs\.dry_run/);
  const lines = workflow.split(/\r?\n/);
  let runIndent = null;
  for (const line of lines) {
    const indent = line.search(/\S/);
    if (runIndent !== null && line.trim() && indent <= runIndent) runIndent = null;
    if (runIndent === null && /^\s*run:\s*\|/.test(line)) runIndent = indent;
    if (runIndent !== null && line.includes("${{ secrets.")) {
      assert.fail(`Secret expression appears inside a run block: ${line}`);
    }
  }
});
