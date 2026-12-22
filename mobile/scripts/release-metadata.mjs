#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadReleaseLineage, validateReleaseLineage } from "./release-lineage.mjs";

export const MAX_BUILD_NUMBER = 2_100_000_000;
export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const CHANNEL_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const CERT_SHA256_RE = /^[0-9a-fA-F]{64}$/;
const EXACT_COMMIT_RE = /^[0-9a-fA-F]{40}$/;

function positiveBuildNumber(value, label) {
  const raw = String(value ?? "").trim();
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${label} must be a positive decimal integer`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_BUILD_NUMBER) {
    throw new Error(`${label} must be between 1 and ${MAX_BUILD_NUMBER}`);
  }
  return parsed;
}

function nonNegativeBuildNumber(value, label) {
  const raw = String(value ?? "").trim();
  if (raw === "0") return 0;
  return positiveBuildNumber(raw, label);
}

function parseBoolean(value, label) {
  if (typeof value === "boolean") return value;
  const raw = String(value ?? "").trim().toLowerCase();
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${label} must be true or false`);
}

function requireCertificateFingerprint(value, label) {
  const raw = String(value ?? "").trim();
  if (!CERT_SHA256_RE.test(raw)) {
    throw new Error(`${label} must be a 64-character hexadecimal SHA-256`);
  }
  return raw.toLowerCase();
}

export function resolveReleaseMetadata({
  packageJson,
  appJson,
  versionInput = "",
  buildNumberInput = "",
  channelInput = "stable",
  sourceCommit = "",
  previousBuildNumberInput = "",
  dryRun = true,
  publishAndroidPlay = false,
  publishIosTestflight = false,
  androidExpectedCertificateSha256 = "",
  iosExpectedCertificateSha256 = "",
  lineage = null,
  preview = false,
}) {
  const packageVersion = String(packageJson?.version ?? "").trim();
  const appVersion = String(appJson?.expo?.version ?? "").trim();
  if (!SEMVER_RE.test(packageVersion)) throw new Error("mobile/package.json version is not valid SemVer");
  if (packageVersion !== appVersion) {
    throw new Error(`Version mismatch: package.json (${packageVersion}) != app.json (${appVersion})`);
  }
  const requestedVersion = String(versionInput || packageVersion).trim();
  if (requestedVersion !== packageVersion) {
    throw new Error(
      `Release version (${requestedVersion}) must match mobile/package.json (${packageVersion})`,
    );
  }

  const iosBuild = positiveBuildNumber(appJson?.expo?.ios?.buildNumber, "android/ios default build number");
  const androidBuild = positiveBuildNumber(
    appJson?.expo?.android?.versionCode,
    "android versionCode",
  );
  if (iosBuild !== androidBuild) {
    throw new Error("Default iOS buildNumber and Android versionCode must match");
  }
  const buildNumber = buildNumberInput
    ? positiveBuildNumber(buildNumberInput, "build_number")
    : iosBuild;
  const channel = String(channelInput || "stable").trim().toLowerCase();
  if (!CHANNEL_RE.test(channel)) throw new Error("Release channel must match [a-z0-9._-]");
  const isDryRun = parseBoolean(dryRun, "dryRun");
  const publishAndroid = parseBoolean(publishAndroidPlay, "publishAndroidPlay");
  const publishIos = parseBoolean(publishIosTestflight, "publishIosTestflight");
  const isPreview = parseBoolean(preview, "preview");
  if (isPreview && !isDryRun) {
    throw new Error("Preview validation requires dryRun=true");
  }
  if (isDryRun && (publishAndroid || publishIos)) {
    throw new Error("Store publication inputs are forbidden when dryRun=true");
  }

  const baseline = validateReleaseLineage(
    lineage ?? {
      schemaVersion: "sovrel-mobile-release-lineage-v1",
      lastReleasedVersion: null,
      lastReleasedBuildNumber: 0,
      minimumCompatibleBuildNumber: 0,
      androidUploadCertificateSha256: null,
      iosDistributionCertificateSha256: null,
      lastDirectApk: null,
      releases: [],
    },
  );
  const previousRaw = String(previousBuildNumberInput ?? "").trim();
  if (!isPreview && !isDryRun && previousRaw === "") {
    throw new Error("Non-dry-run releases require previous_build_number for build lineage");
  }
  if (previousRaw !== "") {
    const suppliedPrevious = nonNegativeBuildNumber(previousRaw, "previous_build_number");
    if (!isPreview && suppliedPrevious !== baseline.lastReleasedBuildNumber) {
      throw new Error(
        `previous_build_number must match durable lineage lastReleasedBuildNumber=${baseline.lastReleasedBuildNumber}`,
      );
    }
  }
  const previousBuildNumber = baseline.lastReleasedBuildNumber;
  if (!isPreview && previousBuildNumber >= buildNumber) {
    throw new Error("build_number must be greater than the durable released build number");
  }

  const commit = String(sourceCommit ?? "").trim();
  if (!isDryRun && !EXACT_COMMIT_RE.test(commit)) {
    throw new Error("Non-dry-run releases require the exact 40-character source commit");
  }
  if (commit && !/^[0-9a-f]{7,64}$/i.test(commit)) {
    throw new Error("sourceCommit must be a hexadecimal commit ID");
  }
  if (!isDryRun) {
    const androidExpected = requireCertificateFingerprint(
      androidExpectedCertificateSha256,
      "ANDROID_EXPECTED_UPLOAD_CERT_SHA256",
    );
    const iosExpected = requireCertificateFingerprint(
      iosExpectedCertificateSha256,
      "IOS_EXPECTED_SIGNING_CERT_SHA256",
    );
    if (
      baseline.androidUploadCertificateSha256 &&
      baseline.androidUploadCertificateSha256 !== androidExpected
    ) {
      throw new Error("Android expected certificate does not match durable signing lineage");
    }
    if (
      baseline.iosDistributionCertificateSha256 &&
      baseline.iosDistributionCertificateSha256 !== iosExpected
    ) {
      throw new Error("iOS expected certificate does not match durable signing lineage");
    }
  }

  return {
    version: packageVersion,
    buildNumber,
    channel,
    sourceCommit: commit.toLowerCase(),
    previousBuildNumber,
    minimumCompatibleBuildNumber: baseline.minimumCompatibleBuildNumber,
    dryRun: isDryRun,
    preview: isPreview,
    publishAndroidPlay: publishAndroid,
    publishIosTestflight: publishIos,
  };
}

function parseArgs(argv) {
  const allowed = new Set([
    "--version",
    "--build-number",
    "--channel",
    "--github-output",
    "--previous-build-number",
    "--dry-run",
    "--publish-android-play",
    "--publish-ios-testflight",
    "--lineage-file",
    "--preview",
  ]);
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!allowed.has(key)) {
      throw new Error(`Unknown argument: ${key}`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${key} requires a value`);
    out[key.slice(2)] = value;
    index += 1;
  }
  return out;
}

function loadJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const mobileRoot = path.resolve(here, "..");
  const args = parseArgs(process.argv.slice(2));
  const metadata = resolveReleaseMetadata({
    packageJson: loadJson(path.join(mobileRoot, "package.json")),
    appJson: loadJson(path.join(mobileRoot, "app.json")),
    versionInput: args.version,
    buildNumberInput: args["build-number"] ?? process.env.SOVREL_MOBILE_BUILD_NUMBER,
    channelInput: args.channel ?? process.env.SOVREL_MOBILE_CHANNEL,
    sourceCommit: process.env.GITHUB_SHA,
    previousBuildNumberInput: args["previous-build-number"] ?? "",
    dryRun: args["dry-run"] ?? true,
    publishAndroidPlay: args["publish-android-play"] ?? false,
    publishIosTestflight: args["publish-ios-testflight"] ?? false,
    androidExpectedCertificateSha256: process.env.ANDROID_EXPECTED_UPLOAD_CERT_SHA256,
    iosExpectedCertificateSha256: process.env.IOS_EXPECTED_SIGNING_CERT_SHA256,
    lineage: loadReleaseLineage(args["lineage-file"]),
    preview: args.preview ?? false,
  });
  if (args["github-output"]) {
    fs.appendFileSync(
      args["github-output"],
      [
        `version=${metadata.version}`,
        `build_number=${metadata.buildNumber}`,
        `channel=${metadata.channel}`,
        `source_commit=${metadata.sourceCommit}`,
        `previous_build_number=${metadata.previousBuildNumber}`,
        `minimum_compatible_build_number=${metadata.minimumCompatibleBuildNumber}`,
        `dry_run=${metadata.dryRun}`,
        `preview=${metadata.preview}`,
        `publish_android_play=${metadata.publishAndroidPlay}`,
        `publish_ios_testflight=${metadata.publishIosTestflight}`,
      ].join("\n") + "\n",
    );
  }
  process.stdout.write(`${JSON.stringify(metadata)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
