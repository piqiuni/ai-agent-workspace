#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FORBIDDEN_PRODUCTION_BUNDLE_MARKERS = Object.freeze([
  "fixtures/demoData",
  "demoData",
  "fixtureGateway",
  "fixturePlatform",
  "fixtureStorage",
  "fixtures/inspectors",
  "useFixture",
  "gw:v1:preview",
  "fixture-connection-v1",
  "fixture-capabilities-v1",
  "gw:demo:studio",
  "session-mobile",
  "Build Host · zgca",
  "Approve workspace command",
  "Native mobile shell and protocol",
]);

const ALLOWED_PRODUCTION_DEMO_SOURCES = new Set([
  "/src/demo/productionRuntime.ts",
  "/src/demo/uiProductionRuntime.ts",
]);

const FORBIDDEN_PRODUCTION_SOURCE_PATTERN =
  /(^|\/)fixtures\/|fixtureGateway|fixtureStorage|useFixture|fixtureIdentity|demoData\.|SessionInspectorSheet/i;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function normalizeSource(source) {
  return String(source).replaceAll("\\", "/");
}

export function isForbiddenProductionSource(source) {
  const normalized = normalizeSource(source);
  if (/(^|\/)src\/demo\//i.test(normalized)) {
    return !ALLOWED_PRODUCTION_DEMO_SOURCES.has(normalized);
  }
  return FORBIDDEN_PRODUCTION_SOURCE_PATTERN.test(normalized);
}

export function scanProductionBundleDir(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`production bundle directory not found: ${dir}`);
  }
  const files = walk(dir);
  if (files.length === 0) {
    throw new Error(`production bundle directory is empty: ${dir}`);
  }
  const findings = [];
  const maps = [];
  const sourceGraph = new Set();
  for (const file of files) {
    const bytes = fs.readFileSync(file);
    for (const marker of FORBIDDEN_PRODUCTION_BUNDLE_MARKERS) {
      if (bytes.includes(Buffer.from(marker, "utf8"))) {
        findings.push({ file: path.relative(dir, file).split(path.sep).join("/"), marker });
      }
    }
    if (file.endsWith(".map")) {
      let parsed;
      try {
        parsed = JSON.parse(bytes.toString("utf8"));
      } catch {
        findings.push({
          file: path.relative(dir, file).split(path.sep).join("/"),
          marker: "invalid-source-map",
        });
        continue;
      }
      if (
        !parsed ||
        parsed.version !== 3 ||
        !Array.isArray(parsed.sources) ||
        parsed.sources.length === 0
      ) {
        findings.push({
          file: path.relative(dir, file).split(path.sep).join("/"),
          marker: "invalid-source-map",
        });
        continue;
      }
      maps.push(file);
      for (const source of parsed.sources) {
        const normalized = normalizeSource(source);
        sourceGraph.add(normalized);
        if (isForbiddenProductionSource(normalized)) {
          findings.push({
            file: path.relative(dir, file).split(path.sep).join("/"),
            marker: `dependency:${normalized}`,
          });
        }
      }
    }
  }
  if (maps.length === 0) {
    throw new Error(
      `production bundle has no Metro source map; export with --source-maps external: ${dir}`,
    );
  }
  return { files: files.length, maps: maps.length, sources: sourceGraph.size, findings };
}

function main(argv = process.argv.slice(2)) {
  const dirs = argv.length > 0 ? argv : ["dist-ci/android", "dist-ci/ios"];
  let files = 0;
  let maps = 0;
  let sources = 0;
  const findings = [];
  for (const dir of dirs) {
    const result = scanProductionBundleDir(path.resolve(dir));
    files += result.files;
    maps += result.maps;
    sources += result.sources;
    findings.push(...result.findings.map((finding) => ({ dir, ...finding })));
  }
  if (findings.length > 0) {
    console.error("[production-bundle] demo/fixture leakage detected:");
    for (const finding of findings) {
      console.error(`  ${finding.dir}/${finding.file}: ${finding.marker}`);
    }
    return 1;
  }
  console.log(
    `[production-bundle] OK: scanned ${files} file(s), ${maps} Metro source map(s), ${sources} resolved module(s) across ${dirs.length} bundle dir(s); no demo fixture dependencies or markers`,
  );
  return 0;
}

const current = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(current)) {
  process.exitCode = main();
}
