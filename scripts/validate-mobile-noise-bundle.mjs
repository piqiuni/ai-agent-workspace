#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  MOBILE_NOISE_MANIFEST_VERSION,
  assertTargetTripleMatchesPlatform,
  mobileNoisePlatform,
  verifySidecarSmoke,
} from "./build-mobile-noise.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function validateMobileNoiseBundle(options = {}) {
  const platformKey = options.platformKey ?? mobileNoisePlatform();
  const root = path.resolve(
    options.root ?? path.join(repoRoot, "artifacts", "mobile-noise"),
  );
  const manifestPath = path.join(root, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Mobile Noise manifest is missing: ${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (
    manifest.schemaVersion !== MOBILE_NOISE_MANIFEST_VERSION ||
    manifest.platform !== platformKey ||
    typeof manifest.targetTriple !== "string" ||
    !manifest.targetTriple.trim() ||
    manifest.buildTarget !== manifest.targetTriple ||
    typeof manifest.binary !== "string" ||
    !manifest.binary.startsWith(`${platformKey}/`) ||
    !/^[0-9a-f]{64}$/u.test(String(manifest.sha256))
  ) {
    throw new Error("Mobile Noise bundle manifest is invalid");
  }
  assertTargetTripleMatchesPlatform(manifest.targetTriple, platformKey);
  const binary = path.resolve(root, manifest.binary);
  if (!binary.startsWith(`${root}${path.sep}`) || !fs.existsSync(binary)) {
    throw new Error(`Mobile Noise executable is missing from the bundle: ${binary}`);
  }
  const actual = createHash("sha256").update(fs.readFileSync(binary)).digest("hex");
  if (actual !== manifest.sha256) {
    throw new Error("Mobile Noise executable checksum does not match manifest.json");
  }
  if (process.platform !== "win32") {
    const mode = fs.statSync(binary).mode;
    if ((mode & 0o111) === 0) {
      throw new Error("Mobile Noise executable does not have execute permission");
    }
  }
  if (options.smoke !== false) {
    const buildTarget = verifySidecarSmoke(binary);
    if (buildTarget !== manifest.targetTriple) {
      throw new Error(
        `Mobile Noise executable target ${buildTarget} does not match manifest ${manifest.targetTriple}`,
      );
    }
  }
  return { root, manifest, binary };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    let root;
    for (let index = 0; index < args.length; index += 1) {
      if (args[index] === "--root") root = args[++index];
      else throw new Error(`Unknown argument: ${args[index]}`);
    }
    const validated = validateMobileNoiseBundle(root ? { root } : {});
    console.log(
      `[mobile-noise] bundle OK: ${validated.manifest.platform} ${validated.manifest.targetTriple} sha256=${validated.manifest.sha256}`,
    );
  } catch (error) {
    console.error(`[mobile-noise] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
