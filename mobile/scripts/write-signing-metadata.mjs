#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const allowed = new Set(["verified", "ephemeral-test-only", "unsigned-simulator"]);
const args = process.argv.slice(2);
const values = {};
for (let index = 0; index < args.length; index += 2) values[args[index]] = args[index + 1];
for (const key of ["--output", "--file-name", "--platform", "--format", "--signature-status"]) {
  if (!values[key]) throw new Error(`${key} is required`);
}
if (!allowed.has(values["--signature-status"])) throw new Error("Invalid signature status");
const metadata = {
  fileName: values["--file-name"],
  platform: values["--platform"],
  format: values["--format"],
  distributionChannel: values["--distribution-channel"] || "direct",
  signatureStatus: values["--signature-status"],
  certificateSha256: values["--certificate-sha256"] || null,
};
fs.mkdirSync(path.dirname(values["--output"]), { recursive: true });
fs.writeFileSync(values["--output"], `${JSON.stringify(metadata, null, 2)}\n`);
