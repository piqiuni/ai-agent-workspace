#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  assertReleaseManifestForUpload,
  verifyFileAgainstManifest,
} from "./generate-mobile-manifest.mjs";
import { loadReleaseLineage } from "./release-lineage.mjs";

const VALUE_FLAGS = new Set([
  "--manifest",
  "--file",
  "--name",
  "--platform",
  "--format",
  "--distribution-channel",
  "--expected-certificate-sha256",
  "--source-commit",
  "--expected-version",
  "--expected-build-number",
  "--lineage-file",
]);

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--require-release") {
      values["require-release"] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) throw new Error(`Unknown argument: ${flag}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${flag} requires a value`);
    }
    values[flag.slice(2)] = value;
    index += 1;
  }
  return values;
}

function main() {
  const values = parseArgs(process.argv.slice(2));
  if (!values.manifest || !values.file) throw new Error("--manifest and --file are required");
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(values.manifest, "utf8"));
  } catch {
    throw new Error("Manifest is not valid JSON");
  }
  const filePath = path.resolve(values.file);
  const expectedName = values.name || path.basename(filePath);
  const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const appJson = JSON.parse(fs.readFileSync(path.join(mobileRoot, "app.json"), "utf8"));
  const expectedApplicationIds = {
    android: appJson?.expo?.android?.package,
    ios: appJson?.expo?.ios?.bundleIdentifier,
  };
  let entry;
  if (values["require-release"]) {
    for (const required of [
      "platform",
      "format",
      "distribution-channel",
      "expected-certificate-sha256",
      "source-commit",
      "expected-version",
      "expected-build-number",
    ]) {
      if (!values[required]) throw new Error(`--${required} is required for release verification`);
    }
    entry = assertReleaseManifestForUpload(manifest, {
      platform: values.platform,
      format: values.format,
      distributionChannel: values["distribution-channel"],
      expectedCertificateSha256: values["expected-certificate-sha256"],
      expectedSourceCommit: values["source-commit"],
      expectedAppVersion: values["expected-version"],
      expectedBuildNumber: values["expected-build-number"],
      expectedLineage: loadReleaseLineage(values["lineage-file"]),
      expectedApplicationIds,
    });
    if (entry.fileName !== expectedName) {
      throw new Error("Manifest entry does not match the staged file name");
    }
    entry = verifyFileAgainstManifest(manifest, filePath, expectedName);
  } else {
    entry = verifyFileAgainstManifest(manifest, filePath, expectedName);
  }
  process.stdout.write(
    `${JSON.stringify({
      fileName: entry.fileName,
      sha256: entry.sha256,
      sizeBytes: entry.sizeBytes,
      signatureStatus: entry.signatureStatus,
    })}\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
