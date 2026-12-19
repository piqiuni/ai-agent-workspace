#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MAX_BUILD_NUMBER = 2_100_000_000;
export const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const CHANNEL_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

function positiveBuildNumber(value, label) {
  const raw = String(value ?? "").trim();
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${label} must be a positive decimal integer`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_BUILD_NUMBER) {
    throw new Error(`${label} must be between 1 and ${MAX_BUILD_NUMBER}`);
  }
  return parsed;
}

export function resolveReleaseMetadata({
  packageJson,
  appJson,
  versionInput = "",
  buildNumberInput = "",
  channelInput = "stable",
  sourceCommit = "",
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
  const commit = String(sourceCommit ?? "").trim();
  if (commit && !/^[0-9a-f]{7,64}$/i.test(commit)) {
    throw new Error("sourceCommit must be a hexadecimal commit ID");
  }

  return { version: packageVersion, buildNumber, channel, sourceCommit: commit.toLowerCase() };
}

function parseArgs(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!["--version", "--build-number", "--channel", "--github-output"].includes(key)) {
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
  });
  if (args["github-output"]) {
    fs.appendFileSync(
      args["github-output"],
      [
        `version=${metadata.version}`,
        `build_number=${metadata.buildNumber}`,
        `channel=${metadata.channel}`,
        `source_commit=${metadata.sourceCommit}`,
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
