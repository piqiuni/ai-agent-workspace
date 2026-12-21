#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export function normalizeCertificateSha256(raw) {
  const compact = String(raw || "").replace(/[^0-9a-f]/gi, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(compact)) {
    throw new Error("Certificate SHA-256 could not be parsed");
  }
  return compact;
}

export function parseApksignerCertificates(output) {
  const all = [...String(output).matchAll(/certificate SHA-256 digest:\s*([0-9a-f:]{95})/gi)].map(
    (match) => normalizeCertificateSha256(match[1]),
  );
  if (all.length === 0) throw new Error("apksigner output has no certificate digest");
  if (all.length !== 1) throw new Error("APK contains multiple signer certificate digests");
  return all[0];
}

export function parseKeytoolCertificates(output) {
  const all = [...String(output).matchAll(/SHA256:\s*([0-9A-F:]{95})/gi)].map((match) =>
    normalizeCertificateSha256(match[1]),
  );
  if (all.length === 0) throw new Error("keytool output has no SHA256 digest");
  // keytool prints certificate chains in order; the first SHA-256 is the leaf signer.
  return all[0];
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} verification failed with exit code ${result.status}`);
  }
  return `${result.stdout || ""}\n${result.stderr || ""}`;
}

function findApksigner(explicit) {
  if (explicit && fs.existsSync(explicit)) return explicit;
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!sdk) throw new Error("ANDROID_HOME or ANDROID_SDK_ROOT is required");
  const buildTools = path.join(sdk, "build-tools");
  const versions = fs
    .readdirSync(buildTools, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse();
  const names = process.platform === "win32" ? ["apksigner.bat", "apksigner"] : ["apksigner"];
  for (const version of versions) {
    for (const name of names) {
      const candidate = path.join(buildTools, version, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  throw new Error("apksigner was not found in Android build-tools");
}

export function verifyAndroidArtifacts({ apkPath, aabPath, apksignerPath, expectedSha256 }) {
  if (!fs.existsSync(apkPath) || !fs.existsSync(aabPath)) {
    throw new Error("Both APK and AAB must exist");
  }
  const apksigner = findApksigner(apksignerPath);
  const apkCert = parseApksignerCertificates(
    run(apksigner, ["verify", "--verbose", "--print-certs", apkPath]),
  );
  run("jarsigner", ["-verify", "-strict", "-certs", aabPath]);
  const aabCert = parseKeytoolCertificates(run("keytool", ["-printcert", "-jarfile", aabPath]));
  if (apkCert !== aabCert) {
    throw new Error("APK and AAB are not signed by the same upload certificate");
  }
  if (expectedSha256 && normalizeCertificateSha256(expectedSha256) !== apkCert) {
    throw new Error("Artifact certificate does not match the expected upload certificate");
  }
  return { certificateSha256: apkCert, apkVerified: true, aabVerified: true };
}

function main() {
  const args = process.argv.slice(2);
  const values = {};
  for (let index = 0; index < args.length; index += 2) values[args[index]] = args[index + 1];
  if (!values["--apk"] || !values["--aab"]) throw new Error("--apk and --aab are required");
  const result = verifyAndroidArtifacts({
    apkPath: path.resolve(values["--apk"]),
    aabPath: path.resolve(values["--aab"]),
    apksignerPath: values["--apksigner"],
    expectedSha256: values["--expected-sha256"],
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
