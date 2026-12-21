#!/usr/bin/env node

import { createHash, randomBytes } from "node:crypto";

const ROUTE_ID = /^[A-Za-z0-9_-]{16,128}$/;

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

const routeId = option("--route-id") ?? randomBytes(18).toString("base64url");
const credentialMode = option("--credential-mode") ?? "reusable";
const expiresRaw = option("--expires-at");

if (!ROUTE_ID.test(routeId)) {
  process.stderr.write("route id must be 16-128 ASCII letters, digits, underscore or hyphen\n");
  process.exit(2);
}
if (credentialMode !== "reusable" && credentialMode !== "single-use") {
  process.stderr.write("credential mode must be reusable or single-use\n");
  process.exit(2);
}
let expiresAt;
if (expiresRaw !== undefined) {
  expiresAt = Number(expiresRaw);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
    process.stderr.write("--expires-at must be a positive epoch-millisecond integer\n");
    process.exit(2);
  }
}

const gatewayToken = randomBytes(32).toString("base64url");
const mobileToken = randomBytes(32).toString("base64url");
if (gatewayToken === mobileToken) throw new Error("unexpected credential collision");
const routeEntry = {
  routeId,
  gatewayCredentialSha256: sha256(gatewayToken),
  mobileCredentialSha256: sha256(mobileToken),
  credentialMode,
  ...(expiresAt === undefined ? {} : { expiresAt }),
};

process.stdout.write(
  `${JSON.stringify(
    {
      routeEntry,
      joinCredentials: {
        gatewayToken,
        mobileToken,
      },
      warning:
        "joinCredentials are secrets intended for the paired Gateway and mobile device only; never write them into config or repository files",
    },
    null,
    2,
  )}\n`,
);
