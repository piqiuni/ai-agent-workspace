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

const ZIP_ENTRIES = {
  apk: "AndroidManifest.xml",
  aab: "base/manifest/AndroidManifest.xml",
};

export function normalizeCertificateSha256(raw) {
  const text = String(raw || "").trim();
  if (!text || /[^0-9a-fA-F:\s]/u.test(text)) {
    throw new Error("Certificate SHA-256 could not be parsed");
  }
  const compact = text.replace(/[:\s]/g, "").toLowerCase();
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
  if (new Set(all).size !== 1 || all.length !== 1) {
    throw new Error("APK contains multiple signer certificates");
  }
  return all[0];
}

export function parseAapt2Badging(output) {
  const text = String(output || "");
  const lines = [...text.matchAll(/^package:\s+.*$/gm)];
  if (lines.length !== 1) throw new Error("aapt2 output must contain exactly one package line");
  const match = /^package:\s+name='([^']+)'\s+versionCode='([^']+)'\s+versionName='([^']+)'/m.exec(
    lines[0][0],
  );
  if (!match) throw new Error("aapt2 package line has no application/version identity");
  return {
    applicationId: normalizeApplicationId(match[1]),
    versionCode: normalizeVersionCode(match[2]),
    versionName: normalizeVersionName(match[3]),
  };
}

export function parseBundletoolManifest(output) {
  const text = String(output || "");
  let applicationId;
  let versionCode;
  let versionName;
  const tag = /<manifest\b[^>]*>/is.exec(text)?.[0];
  if (tag) {
    const attribute = (name) => {
      const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(["'])(.*?)\\1`, "i").exec(tag);
      return match?.[2];
    };
    applicationId = attribute("package");
    versionCode = attribute("android:versionCode");
    versionName = attribute("android:versionName");
  } else {
    const field = (name) => {
      const match = new RegExp(`^\\s*${name}:\\s*(?:"([^"]+)"|(\\S+))\\s*$`, "m").exec(text);
      return match?.[1] ?? match?.[2];
    };
    applicationId = field("package");
    versionCode = field("versionCode");
    versionName = field("versionName");
  }
  if (!applicationId || !versionCode || !versionName) {
    throw new Error("bundletool manifest has no application/version identity");
  }
  return {
    applicationId: normalizeApplicationId(applicationId),
    versionCode: normalizeVersionCode(versionCode),
    versionName: normalizeVersionName(versionName),
  };
}

export function assertAndroidEmbeddedIdentity(sourceLabel, parsed, expected) {
  if (parsed.applicationId !== expected.applicationId) {
    throw new Error(`${sourceLabel} applicationId does not match expected package`);
  }
  if (parsed.versionName !== expected.versionName) {
    throw new Error(`${sourceLabel} versionName does not match ${expected.versionName}`);
  }
  if (parsed.versionCode !== expected.versionCode) {
    throw new Error(`${sourceLabel} versionCode does not match ${expected.versionCode}`);
  }
  return parsed;
}

export function parseKeytoolCertificates(output) {
  const text = String(output);
  const signerIds = new Set(
    [...text.matchAll(/\bSigner\s+#(\d+)\b/gi)].map((match) => match[1]),
  );
  if (signerIds.size > 1) {
    throw new Error("AAB contains multiple signer certificates");
  }
  const all = [...text.matchAll(/SHA256:\s*([0-9A-F:]{95})/gi)].map((match) =>
    normalizeCertificateSha256(match[1]),
  );
  if (all.length === 0) throw new Error("keytool output has no SHA256 digest");
  // keytool prints certificate chains in order; the first SHA-256 is the leaf signer.
  return all[0];
}

export function assertSignedJarsignerOutput(output) {
  const text = String(output || "");
  if (/jar is unsigned|unsigned jar/i.test(text)) {
    throw new Error("AAB is unsigned");
  }
  if (/jar does not verify|digest error|verification failed/i.test(text)) {
    throw new Error("AAB signature verification failed");
  }
  if (!/jar verified\./i.test(text)) {
    throw new Error("jarsigner did not report a verified AAB");
  }
  return true;
}

export function assertUnsignedJarsignerOutput(output) {
  const text = String(output || "");
  if (/jar verified\./i.test(text)) {
    throw new Error("AAB is unexpectedly signed");
  }
  if (!/jar is unsigned|unsigned jar/i.test(text)) {
    throw new Error("jarsigner did not report an unsigned AAB");
  }
  return true;
}

export function assertUnsignedKeytoolOutput(result) {
  const status = result?.status;
  const text = String(result?.output || "");
  if (
    /\bSigner\s+#\d+\b/i.test(text) ||
    /SHA256:\s*[0-9A-F:]{95}/i.test(text) ||
    /Certificate fingerprints:/i.test(text)
  ) {
    throw new Error("AAB is unexpectedly signed");
  }
  if (/not a signed jar file/i.test(text)) {
    return true;
  }
  if (status === 0) {
    throw new Error("AAB is unexpectedly signed");
  }
  throw new Error("keytool did not report an unsigned AAB");
}

function requireRegularFile(filePath, label) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new Error(`${label} must be an existing regular file`);
  }
}

function findJavaTool(name) {
  const executable = process.platform === "win32" ? `${name}.exe` : name;
  if (process.env.JAVA_HOME) {
    const candidate = path.join(process.env.JAVA_HOME, "bin", executable);
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

function findApksigner(explicit) {
  if (explicit) {
    requireRegularFile(explicit, "apksigner");
    return explicit;
  }
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!sdk) throw new Error("ANDROID_HOME or ANDROID_SDK_ROOT is required");
  const buildTools = path.join(sdk, "build-tools");
  const versions = fs
    .readdirSync(buildTools, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => {
      const leftParts = left.split(/[.-]/).map((part) => Number(part) || 0);
      const rightParts = right.split(/[.-]/).map((part) => Number(part) || 0);
      for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
        const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
        if (difference !== 0) return difference;
      }
      return left.localeCompare(right);
    })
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

function findAapt2(explicit) {
  if (explicit) {
    requireRegularFile(explicit, "aapt2");
    return explicit;
  }
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!sdk) throw new Error("ANDROID_HOME or ANDROID_SDK_ROOT is required");
  const buildTools = path.join(sdk, "build-tools");
  const versions = fs
    .readdirSync(buildTools, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) =>
      right.localeCompare(left, undefined, { numeric: true, sensitivity: "base" }),
    );
  const names = process.platform === "win32" ? ["aapt2.exe", "aapt2"] : ["aapt2"];
  for (const version of versions) {
    for (const name of names) {
      const candidate = path.join(buildTools, version, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  throw new Error("aapt2 was not found in Android build-tools");
}

function resolveBundletool(explicit) {
  const value = explicit || process.env.BUNDLETOOL_JAR;
  if (!value) throw new Error("--bundletool or BUNDLETOOL_JAR is required");
  const resolved = path.resolve(value);
  requireRegularFile(resolved, "bundletool jar");
  return resolved;
}

function expectedAndroidIdentity({ expectedVersionName, expectedVersionCode, expectedApplicationId }) {
  return {
    applicationId: normalizeApplicationId(expectedApplicationId),
    versionName: normalizeVersionName(expectedVersionName),
    versionCode: normalizeVersionCode(expectedVersionCode),
  };
}

function verifyEmbeddedAndroidIdentity({
  apkPath,
  aabPath,
  aapt2Path,
  bundletoolPath,
  expectedVersionName,
  expectedVersionCode,
  expectedApplicationId,
}) {
  const expected = expectedAndroidIdentity({
    expectedVersionName,
    expectedVersionCode,
    expectedApplicationId,
  });
  const aapt2 = findAapt2(aapt2Path);
  const apkIdentity = assertAndroidEmbeddedIdentity(
    "APK",
    parseAapt2Badging(runChecked(aapt2, ["dump", "badging", apkPath])),
    expected,
  );
  const bundletool = resolveBundletool(bundletoolPath);
  const aabIdentity = assertAndroidEmbeddedIdentity(
    "AAB",
    parseBundletoolManifest(
      runChecked(findJavaTool("java"), [
        "-jar",
        bundletool,
        "dump",
        "manifest",
        `--bundle=${aabPath}`,
      ]),
    ),
    expected,
  );
  return { ...apkIdentity, ...aabIdentity };
}

export function buildWindowsBatchInvocation(command, args) {
  const quoted = [command, ...args]
    .map((value) => {
      const text = String(value);
      if (/["%\r\n\0]/u.test(text)) {
        throw new Error(
          "Windows batch argument contains an unsupported control, quote, or percent character",
        );
      }
      return `"${text}"`;
    })
    .join(" ");
  return {
    command: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", `"${quoted}"`],
  };
}

function runRaw(command, args) {
  const isBatchFile = process.platform === "win32" && /\.(?:bat|cmd)$/i.test(command);
  let result;
  if (isBatchFile) {
    const invocation = buildWindowsBatchInvocation(command, args);
    result = spawnSync(invocation.command, invocation.args, {
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: true,
      env: { ...process.env, LC_ALL: "C", LANG: "C" },
    });
  } else {
    result = spawnSync(command, args, {
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, LC_ALL: "C", LANG: "C" },
    });
  }
  if (result.error) throw result.error;
  return {
    status: result.status ?? 1,
    output: `${result.stdout || ""}\n${result.stderr || ""}`,
  };
}

function runChecked(command, args) {
  const result = runRaw(command, args);
  if (result.status !== 0) {
    throw new Error(`${path.basename(command)} failed with exit code ${result.status}`);
  }
  return result.output;
}

function verifyZipEntry(filePath, kind) {
  const output = runChecked(findJavaTool("jar"), ["tf", filePath]);
  const entries = new Set(
    output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  );
  if (!entries.has(ZIP_ENTRIES[kind])) {
    throw new Error(`${kind.toUpperCase()} is missing ${ZIP_ENTRIES[kind]}`);
  }
}

export function verifyAndroidArtifacts({
  apkPath,
  aabPath,
  apksignerPath,
  expectedSha256,
  aapt2Path,
  bundletoolPath,
  expectedVersionName,
  expectedVersionCode,
  expectedApplicationId,
}) {
  requireRegularFile(apkPath, "APK");
  requireRegularFile(aabPath, "AAB");
  verifyZipEntry(apkPath, "apk");
  verifyZipEntry(aabPath, "aab");
  const identity = verifyEmbeddedAndroidIdentity({
    apkPath,
    aabPath,
    aapt2Path,
    bundletoolPath,
    expectedVersionName,
    expectedVersionCode,
    expectedApplicationId,
  });

  const apksigner = findApksigner(apksignerPath);
  const apkCert = parseApksignerCertificates(
    runChecked(apksigner, ["verify", "--verbose", "--print-certs", apkPath]),
  );
  const aabResult = runRaw(findJavaTool("jarsigner"), [
    "-verify",
    "-strict",
    "-certs",
    aabPath,
  ]);
  if (![0, 4].includes(aabResult.status)) {
    throw new Error(`jarsigner failed with exit code ${aabResult.status}`);
  }
  assertSignedJarsignerOutput(aabResult.output);
  const aabCert = parseKeytoolCertificates(
    runChecked(findJavaTool("keytool"), ["-printcert", "-jarfile", aabPath]),
  );
  if (apkCert !== aabCert) {
    throw new Error("APK and AAB are not signed by the same upload certificate");
  }
  if (!expectedSha256) {
    throw new Error("Signed Android verification requires the expected upload certificate SHA-256");
  }
  if (normalizeCertificateSha256(expectedSha256) !== apkCert) {
    throw new Error("Artifact certificate does not match the expected upload certificate");
  }
  return {
    certificateSha256: apkCert,
    apkVerified: true,
    aabVerified: true,
    applicationId: identity.applicationId,
    versionName: identity.versionName,
    versionCode: identity.versionCode,
  };
}

export function verifyUnsignedAndroidArtifacts({
  apkPath,
  aabPath,
  apksignerPath,
  aapt2Path,
  bundletoolPath,
  expectedVersionName,
  expectedVersionCode,
  expectedApplicationId,
}) {
  requireRegularFile(apkPath, "APK");
  requireRegularFile(aabPath, "AAB");
  verifyZipEntry(apkPath, "apk");
  verifyZipEntry(aabPath, "aab");
  const identity = verifyEmbeddedAndroidIdentity({
    apkPath,
    aabPath,
    aapt2Path,
    bundletoolPath,
    expectedVersionName,
    expectedVersionCode,
    expectedApplicationId,
  });

  const apksigner = findApksigner(apksignerPath);
  const apkResult = runRaw(apksigner, ["verify", "--verbose", "--print-certs", apkPath]);
  if (apkResult.status === 0 || /DOES VERIFY/i.test(apkResult.output)) {
    throw new Error("APK is unexpectedly signed");
  }
  if (!/DOES NOT VERIFY|not signed/i.test(apkResult.output)) {
    throw new Error("apksigner did not recognize a valid unsigned APK");
  }

  const aabOutput = runRaw(findJavaTool("jarsigner"), [
    "-verify",
    "-strict",
    "-certs",
    aabPath,
  ]).output;
  assertUnsignedJarsignerOutput(aabOutput);
  const keytoolResult = runRaw(findJavaTool("keytool"), ["-printcert", "-jarfile", aabPath]);
  assertUnsignedKeytoolOutput(keytoolResult);
  return {
    certificateSha256: null,
    apkUnsigned: true,
    aabUnsigned: true,
    signatureStatus: "unsigned-dry-run",
    applicationId: identity.applicationId,
    versionName: identity.versionName,
    versionCode: identity.versionCode,
  };
}

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--unsigned") {
      values.unsigned = true;
      continue;
    }
    if (
      ![
        "--apk",
        "--aab",
        "--apksigner",
        "--aapt2",
        "--bundletool",
        "--expected-sha256",
        "--expected-version",
        "--expected-build-number",
        "--expected-package",
      ].includes(flag)
    ) {
      throw new Error(`Unknown argument: ${flag}`);
    }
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
  for (const required of [
    "apk",
    "aab",
    "expected-version",
    "expected-build-number",
    "expected-package",
  ]) {
    if (!values[required]) throw new Error(`--${required} is required`);
  }
  const common = {
    apkPath: path.resolve(values.apk),
    aabPath: path.resolve(values.aab),
    apksignerPath: values.apksigner,
    aapt2Path: values.aapt2,
    bundletoolPath: values.bundletool,
    expectedVersionName: values["expected-version"],
    expectedVersionCode: values["expected-build-number"],
    expectedApplicationId: values["expected-package"],
  };
  const result = values.unsigned
    ? verifyUnsignedAndroidArtifacts(common)
    : verifyAndroidArtifacts({ ...common, expectedSha256: values["expected-sha256"] });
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
