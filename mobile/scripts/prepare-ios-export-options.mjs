#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const teamPattern = /^[A-Z0-9]{10}$/;
const bundlePattern = /^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*)+$/;
const profilePattern = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}$/;
const methods = new Set([
  "app-store-connect",
  "release-testing",
  "enterprise",
  "debugging",
  "validation",
]);
const escapeXml = (value) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

export function buildIosExportOptions({
  method = "app-store-connect",
  teamId,
  bundleId,
  profile,
} = {}) {
  if (!teamPattern.test(String(teamId ?? ""))) throw new Error("Invalid iOS Team ID");
  if (!bundlePattern.test(String(bundleId ?? ""))) {
    throw new Error("Invalid iOS bundle identifier");
  }
  if (!profilePattern.test(String(profile ?? ""))) {
    throw new Error("Invalid iOS provisioning profile specifier");
  }
  if (!methods.has(method)) throw new Error(`Unsupported export method: ${method}`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>${escapeXml(method)}</string>
  <key>signingStyle</key>
  <string>manual</string>
  <key>teamID</key>
  <string>${escapeXml(teamId)}</string>
  <key>destination</key>
  <string>export</string>
  <key>stripSwiftSymbols</key>
  <true/>
  <key>provisioningProfiles</key>
  <dict>
    <key>${escapeXml(bundleId)}</key>
    <string>${escapeXml(profile)}</string>
  </dict>
</dict>
</plist>
`;
}

function parseArgs(argv) {
  const allowed = new Set(["--output", "--method", "--team-id", "--bundle-id", "--profile"]);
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
  for (const required of ["output", "team-id", "bundle-id", "profile"]) {
    if (!values[required]) throw new Error(`--${required} is required`);
  }
  const plist = buildIosExportOptions({
    method: values.method || "app-store-connect",
    teamId: values["team-id"],
    bundleId: values["bundle-id"],
    profile: values.profile,
  });
  const output = path.resolve(values.output);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, plist);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
