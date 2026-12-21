#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const args = process.argv.slice(2);
const values = {};
for (let index = 0; index < args.length; index += 2) values[args[index]] = args[index + 1];
const output = values["--output"];
const method = values["--method"] || "app-store-connect";
const teamId = values["--team-id"];
const bundleId = values["--bundle-id"];
const profile = values["--profile"];
const teamPattern = /^[A-Z0-9]{10}$/;
const bundlePattern = /^[A-Za-z0-9][A-Za-z0-9.-]+$/;
const profiles = new Set(["app-store-connect", "release-testing", "enterprise", "debugging", "validation"]);
const escapeXml = (value) =>
  String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

if (!output || !teamId || !bundleId || !profile) {
  throw new Error("--output, --team-id, --bundle-id and --profile are required");
}
if (!teamPattern.test(teamId)) throw new Error("Invalid iOS Team ID");
if (!bundlePattern.test(bundleId)) throw new Error("Invalid iOS bundle identifier");
if (!profiles.has(method)) throw new Error(`Unsupported export method: ${method}`);

const plist = `<?xml version="1.0" encoding="UTF-8"?>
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
fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
fs.writeFileSync(output, plist);
