#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const ANDROID_PUBLISHER_SCOPE = "https://www.googleapis.com/auth/androidpublisher";
export const PLAY_STATUSES = new Set(["draft", "inProgress", "halted", "completed"]);
export const PLAY_TRACKS = new Set(["internal", "alpha", "beta", "production"]);

export function parseServiceAccountJson(raw) {
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw new Error("Google Play service account JSON is not valid");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Google Play service account JSON must be an object");
  }
  return parsed;
}

export function createServiceAccountJwt(serviceAccount, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!serviceAccount?.client_email || !serviceAccount?.private_key) {
    throw new Error("Google Play service account JSON is missing client_email or private_key");
  }
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", typ: "JWT" });
  const claims = encode({
    iss: serviceAccount.client_email,
    scope: ANDROID_PUBLISHER_SCOPE,
    aud: "https://oauth2.googleapis.com/token",
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  });
  const signingInput = `${header}.${claims}`;
  const signature = crypto.sign("RSA-SHA256", Buffer.from(signingInput), serviceAccount.private_key);
  return `${signingInput}.${signature.toString("base64url")}`;
}

export function buildTrackRelease({ versionCode, releaseName, status, releaseNotes = [] }) {
  if (!PLAY_STATUSES.has(status)) throw new Error(`Unsupported Play release status: ${status}`);
  const numeric = Number(versionCode);
  if (!/^\d+$/.test(String(versionCode)) || !Number.isSafeInteger(numeric) || numeric <= 0) {
    throw new Error("Google Play version code must be a positive integer");
  }
  const notes = releaseNotes.map((entry) => {
    if (!entry?.language || typeof entry.text !== "string" || entry.text.length > 500) {
      throw new Error("Each release note requires a language and at most 500 characters");
    }
    return { language: entry.language, text: entry.text };
  });
  return {
    name: String(releaseName || `${numeric}`).slice(0, 100),
    versionCodes: [String(versionCode)],
    status,
    ...(notes.length > 0 ? { releaseNotes: notes } : {}),
  };
}

async function requireJson(response, label) {
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${label} returned non-JSON HTTP ${response.status}`);
  }
  if (!response.ok) {
    throw new Error(`${label} failed with HTTP ${response.status}`);
  }
  return body;
}

export async function uploadBundleToPlay({
  fetchImpl = globalThis.fetch,
  serviceAccount,
  packageName,
  aabPath,
  track,
  releaseStatus,
  releaseName,
  releaseNotes = [],
  nowSeconds,
  expectedVersionCode,
}) {
  if (!/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/.test(packageName || "")) {
    throw new Error("Invalid Android package name");
  }
  if (!PLAY_TRACKS.has(track)) throw new Error(`Unsupported Play track: ${track}`);
  const expectedCode = expectedVersionCode === undefined ? null : String(expectedVersionCode);
  if (expectedCode !== null && !/^[1-9]\d*$/.test(expectedCode)) {
    throw new Error("Expected Google Play version code must be a positive integer");
  }
  const bundle = fs.readFileSync(aabPath);
  const jwt = createServiceAccountJwt(serviceAccount, nowSeconds);
  const tokenResponse = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  const tokenBody = await requireJson(tokenResponse, "OAuth token exchange");
  if (!tokenBody.access_token) throw new Error("OAuth token exchange returned no access token");
  const authorization = `Bearer ${tokenBody.access_token}`;
  const base = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}`;
  const editResponse = await fetchImpl(`${base}/edits`, {
    method: "POST",
    headers: { authorization, "content-type": "application/json" },
    body: "{}",
  });
  const edit = await requireJson(editResponse, "Play edit creation");
  if (!edit.id) throw new Error("Play edit creation returned no edit ID");
  const editBase = `${base}/edits/${encodeURIComponent(edit.id)}`;
  try {
    const initResponse = await fetchImpl(
      `https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/edits/${encodeURIComponent(edit.id)}/bundles?uploadType=resumable`,
      {
        method: "POST",
        headers: {
          authorization,
          "content-type": "application/json",
          "x-upload-content-type": "application/octet-stream",
          "x-upload-content-length": String(bundle.byteLength),
        },
        body: "{}",
      },
    );
    if (!initResponse.ok) throw new Error(`Play upload initialization failed with HTTP ${initResponse.status}`);
    const uploadUrl = initResponse.headers.get("location");
    if (!uploadUrl) throw new Error("Play upload initialization returned no Location");
    const uploadResponse = await fetchImpl(uploadUrl, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream", "content-length": String(bundle.byteLength) },
      body: bundle,
    });
    const uploaded = await requireJson(uploadResponse, "Play bundle upload");
    if (!uploaded.versionCode) throw new Error("Play bundle upload returned no versionCode");
    if (expectedCode !== null && String(uploaded.versionCode) !== expectedCode) {
      throw new Error("Uploaded Google Play version code does not match the release metadata");
    }
    const release = buildTrackRelease({
      versionCode: uploaded.versionCode,
      releaseName,
      status: releaseStatus,
      releaseNotes,
    });
    const trackResponse = await fetchImpl(`${editBase}/tracks/${encodeURIComponent(track)}`, {
      method: "PUT",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ releases: [release] }),
    });
    await requireJson(trackResponse, "Play track update");
    const commitResponse = await fetchImpl(`${editBase}:commit`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: "{}",
    });
    const committed = await requireJson(commitResponse, "Play edit commit");
    return { editId: edit.id, versionCode: String(uploaded.versionCode), track, status: releaseStatus, id: committed.id };
  } catch (error) {
    try {
      await fetchImpl(`${editBase}`, { method: "DELETE", headers: { authorization } });
    } catch {
      // Best-effort abort only; never retry an ambiguous upload.
    }
    throw error;
  }
}

export function writePlaySubmissionReceipt(filePath, receipt) {
  const payload = {
    ...receipt,
    schemaVersion: "sovrel-mobile-submission-receipt-v1",
    platform: "android",
    store: "google-play",
    submitted: true,
    storeProcessingVerified: false,
  };
  const temporary = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`);
  fs.renameSync(temporary, filePath);
}

async function main() {
  const env = process.env;
  const required = [
    "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON",
    "GOOGLE_PLAY_PACKAGE_NAME",
    "GOOGLE_PLAY_AAB",
    "GOOGLE_PLAY_EXPECTED_VERSION_CODE",
  ];
  for (const name of required) {
    if (!env[name]) throw new Error(`${name} is required`);
  }
  const serviceAccount = parseServiceAccountJson(
    fs.readFileSync(env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON, "utf8"),
  );
  let releaseNotes = [];
  if (env.GOOGLE_PLAY_RELEASE_NOTES_JSON) {
    try {
      releaseNotes = JSON.parse(fs.readFileSync(env.GOOGLE_PLAY_RELEASE_NOTES_JSON, "utf8"));
    } catch {
      throw new Error("Release notes JSON is not valid");
    }
    if (!Array.isArray(releaseNotes)) throw new Error("Release notes JSON must be an array");
  }
  const result = await uploadBundleToPlay({
    serviceAccount,
    packageName: env.GOOGLE_PLAY_PACKAGE_NAME,
    aabPath: env.GOOGLE_PLAY_AAB,
    track: env.GOOGLE_PLAY_TRACK || "internal",
    releaseStatus: env.GOOGLE_PLAY_RELEASE_STATUS || "draft",
    releaseName: env.GOOGLE_PLAY_RELEASE_NAME,
    releaseNotes,
    expectedVersionCode: env.GOOGLE_PLAY_EXPECTED_VERSION_CODE,
  });
  if (env.GOOGLE_PLAY_UPLOAD_RECEIPT) {
    writePlaySubmissionReceipt(env.GOOGLE_PLAY_UPLOAD_RECEIPT, {
      packageName: env.GOOGLE_PLAY_PACKAGE_NAME,
      track: result.track,
      releaseStatus: result.status,
      versionCode: result.versionCode,
      submittedAt: new Date().toISOString(),
    });
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
