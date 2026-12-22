#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  normalizeApplicationId,
  normalizeVersionCode,
  normalizeVersionName,
} from "./signing-identity.mjs";

const DEFAULT_PLISTBUDDY = "/usr/libexec/PlistBuddy";

function defaultRun(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`PlistBuddy failed reading ${args[1] ?? "Info.plist"}`);
  }
  return String(result.stdout || "").trim();
}

export function readIosMetadata({ appPath, plistBuddyPath = DEFAULT_PLISTBUDDY, run = defaultRun }) {
  const infoPlist = path.join(appPath, "Info.plist");
  if (!fs.existsSync(infoPlist) || !fs.statSync(infoPlist).isFile()) {
    throw new Error("iOS app Info.plist is missing");
  }
  const read = (key) => run(plistBuddyPath, ["-c", `Print :${key}`, infoPlist]).trim();
  return {
    applicationId: normalizeApplicationId(read("CFBundleIdentifier")),
    versionName: normalizeVersionName(read("CFBundleShortVersionString")),
    versionCode: normalizeVersionCode(read("CFBundleVersion")),
  };
}

export function assertIosEmbeddedIdentity(actual, expected) {
  if (actual.applicationId !== expected.applicationId) {
    throw new Error("iOS CFBundleIdentifier does not match expected bundle identifier");
  }
  if (actual.versionName !== expected.versionName) {
    throw new Error("iOS CFBundleShortVersionString does not match expected version");
  }
  if (actual.versionCode !== expected.versionCode) {
    throw new Error("iOS CFBundleVersion does not match expected build number");
  }
  return actual;
}

export function verifyIosArtifactIdentity({
  appPath,
  expectedBundleId,
  expectedVersionName,
  expectedVersionCode,
  plistBuddyPath = DEFAULT_PLISTBUDDY,
  run = defaultRun,
}) {
  const actual = readIosMetadata({ appPath, plistBuddyPath, run });
  return assertIosEmbeddedIdentity(actual, {
    applicationId: normalizeApplicationId(expectedBundleId),
    versionName: normalizeVersionName(expectedVersionName),
    versionCode: normalizeVersionCode(expectedVersionCode),
  });
}

function parseArgs(argv) {
  const allowed = new Set([
    "--app",
    "--bundle-id",
    "--expected-version",
    "--expected-build-number",
    "--plistbuddy",
  ]);
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!allowed.has(flag) || value === undefined || value.startsWith("--")) {
      throw new Error(`Invalid argument near ${flag ?? ""}`);
    }
    values[flag.slice(2)] = value;
  }
  return values;
}

function main() {
  const values = parseArgs(process.argv.slice(2));
  for (const required of ["app", "bundle-id", "expected-version", "expected-build-number"]) {
    if (!values[required]) throw new Error(`--${required} is required`);
  }
  const result = verifyIosArtifactIdentity({
    appPath: path.resolve(values.app),
    expectedBundleId: values["bundle-id"],
    expectedVersionName: values["expected-version"],
    expectedVersionCode: values["expected-build-number"],
    plistBuddyPath: values.plistbuddy || DEFAULT_PLISTBUDDY,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
