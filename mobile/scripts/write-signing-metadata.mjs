#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  normalizeApplicationId,
  normalizeIsoTimestamp,
  normalizeProfileSpecifier,
  normalizeProfileUuid,
  normalizeTeamId,
  normalizeVersionCode,
  normalizeVersionName,
} from "./signing-identity.mjs";

export const SIGNATURE_STATUSES = new Set([
  "verified",
  "unsigned-dry-run",
  "unsigned-simulator",
]);

const SIGNING_RULES = {
  "android/apk/direct": {
    statuses: new Set(["verified", "unsigned-dry-run"]),
    extension: ".apk",
  },
  "android/aab/google-play-upload": {
    statuses: new Set(["verified", "unsigned-dry-run"]),
    extension: ".aab",
  },
  "ios/ipa/app-store-connect": {
    statuses: new Set(["verified"]),
    extension: ".ipa",
  },
  "ios/simulator-zip/simulator": {
    statuses: new Set(["unsigned-simulator"]),
    extension: ".zip",
  },
};

const SAFE_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._+ -]{0,199}$/;
const CERT_SHA256 = /^[0-9a-f]{64}$/;

export function normalizeCertificateSha256(raw) {
  const value = String(raw ?? "").replace(/[:\s]/g, "").toLowerCase();
  if (!CERT_SHA256.test(value)) {
    throw new Error("certificateSha256 must be a 64-character hexadecimal SHA-256");
  }
  return value;
}

export function buildSigningMetadata({
  fileName,
  platform,
  format,
  distributionChannel,
  signatureStatus,
  certificateSha256 = null,
  applicationId,
  versionName,
  versionCode,
  teamId = null,
  provisioningProfileUuid = null,
  provisioningProfileSpecifier = null,
  provisioningProfileExpiresAt = null,
}) {
  if (typeof fileName !== "string" || !SAFE_FILENAME.test(fileName) || fileName.includes("..")) {
    throw new Error("Artifact filename is unsafe");
  }
  const key = `${platform}/${format}/${distributionChannel}`;
  const rule = SIGNING_RULES[key];
  if (!rule) {
    throw new Error(`Unsupported signing metadata combination: ${key}`);
  }
  if (!SIGNATURE_STATUSES.has(signatureStatus) || !rule.statuses.has(signatureStatus)) {
    throw new Error(`Unsupported signatureStatus ${signatureStatus} for ${key}`);
  }
  if (!fileName.toLowerCase().endsWith(rule.extension)) {
    throw new Error(`Artifact filename must end with ${rule.extension}`);
  }
  const normalizedCertificate =
    certificateSha256 === null || certificateSha256 === undefined || certificateSha256 === ""
      ? null
      : normalizeCertificateSha256(certificateSha256);
  if (signatureStatus === "verified" && !normalizedCertificate) {
    throw new Error("Verified artifacts require certificateSha256");
  }
  if (signatureStatus !== "verified" && normalizedCertificate) {
    throw new Error("Unsigned artifacts must not declare certificateSha256");
  }
  const normalizedApplicationId = normalizeApplicationId(applicationId);
  const normalizedVersionName = normalizeVersionName(versionName);
  const normalizedVersionCode = normalizeVersionCode(versionCode);
  const verifiedIosIpa =
    platform === "ios" && format === "ipa" && signatureStatus === "verified";
  const suppliedIosIdentity = [
    teamId,
    provisioningProfileUuid,
    provisioningProfileSpecifier,
    provisioningProfileExpiresAt,
  ];
  if (verifiedIosIpa) {
    if (suppliedIosIdentity.some((value) => value === null || value === undefined || value === "")) {
      throw new Error(
        "Verified iOS IPA requires teamId, provisioningProfileUuid, provisioningProfileSpecifier and provisioningProfileExpiresAt",
      );
    }
  } else if (suppliedIosIdentity.some((value) => value !== null && value !== undefined && value !== "")) {
    throw new Error("iOS signing identity fields are only allowed on a verified iOS IPA");
  }
  return {
    fileName,
    platform,
    format,
    distributionChannel,
    signatureStatus,
    certificateSha256: normalizedCertificate,
    applicationId: normalizedApplicationId,
    versionName: normalizedVersionName,
    versionCode: normalizedVersionCode,
    teamId: verifiedIosIpa ? normalizeTeamId(teamId) : null,
    provisioningProfileUuid: verifiedIosIpa
      ? normalizeProfileUuid(provisioningProfileUuid)
      : null,
    provisioningProfileSpecifier: verifiedIosIpa
      ? normalizeProfileSpecifier(provisioningProfileSpecifier)
      : null,
    provisioningProfileExpiresAt: verifiedIosIpa
      ? normalizeIsoTimestamp(provisioningProfileExpiresAt)
      : null,
  };
}

function parseArgs(argv) {
  const allowed = new Set([
    "--output",
    "--file-name",
    "--platform",
    "--format",
    "--distribution-channel",
    "--signature-status",
    "--certificate-sha256",
    "--application-id",
    "--version-name",
    "--version-code",
    "--team-id",
    "--profile-uuid",
    "--profile-specifier",
    "--profile-expires-at",
  ]);
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!allowed.has(flag) || value === undefined || value.startsWith("--")) {
      throw new Error(`Invalid argument: ${flag ?? ""}`);
    }
    values[flag.slice(2)] = value;
  }
  return values;
}

function main() {
  const values = parseArgs(process.argv.slice(2));
  for (const key of [
    "output",
    "file-name",
    "platform",
    "format",
    "distribution-channel",
    "signature-status",
    "application-id",
    "version-name",
    "version-code",
  ]) {
    if (!values[key]) throw new Error(`--${key} is required`);
  }
  const metadata = buildSigningMetadata({
    fileName: values["file-name"],
    platform: values.platform,
    format: values.format,
    distributionChannel: values["distribution-channel"],
    signatureStatus: values["signature-status"],
    certificateSha256: values["certificate-sha256"] ?? null,
    applicationId: values["application-id"],
    versionName: values["version-name"],
    versionCode: values["version-code"],
    teamId: values["team-id"] ?? null,
    provisioningProfileUuid: values["profile-uuid"] ?? null,
    provisioningProfileSpecifier: values["profile-specifier"] ?? null,
    provisioningProfileExpiresAt: values["profile-expires-at"] ?? null,
  });
  const output = path.resolve(values.output);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, `${JSON.stringify(metadata, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
