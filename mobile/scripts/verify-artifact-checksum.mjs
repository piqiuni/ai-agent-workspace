#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { verifyFileAgainstManifest } from "./generate-mobile-manifest.mjs";

const args = process.argv.slice(2);
const values = {};
for (let index = 0; index < args.length; index += 2) values[args[index]] = args[index + 1];
if (!values["--manifest"] || !values["--file"]) throw new Error("--manifest and --file are required");
const manifest = JSON.parse(fs.readFileSync(values["--manifest"], "utf8"));
const entry = verifyFileAgainstManifest(
  manifest,
  path.resolve(values["--file"]),
  values["--name"] || path.basename(values["--file"]),
);
process.stdout.write(`${JSON.stringify({ fileName: entry.fileName, sha256: entry.sha256, sizeBytes: entry.sizeBytes })}\n`);
