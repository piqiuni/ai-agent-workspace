import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { scanProductionBundleDir } from "./check-production-bundle.mjs";

function tempBundle(content, sources = ["/src/features/connect/GatewaySourceProvider.tsx"]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-bundle-gate-"));
  const bundle = path.join(root, "bundle");
  fs.mkdirSync(bundle);
  fs.writeFileSync(path.join(bundle, "index.js"), content);
  fs.writeFileSync(
    path.join(bundle, "index.js.map"),
    JSON.stringify({ version: 3, sources }),
  );
  return { root, bundle };
}

test("production bundle gate rejects fixture data markers", () => {
  const { root, bundle } = tempBundle("const label = 'demoData'; gw:demo:studio;");
  try {
    const result = scanProductionBundleDir(bundle);
    assert.ok(result.findings.some((entry) => entry.marker === "gw:demo:studio"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("production bundle gate accepts fixture-free output", () => {
  const { root, bundle } = tempBundle("const mode = 'real-ready'; const host = 'Controlled Host';");
  try {
    const result = scanProductionBundleDir(bundle);
    assert.equal(result.files, 2);
    assert.equal(result.maps, 1);
    assert.deepEqual(result.findings, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("production bundle gate rejects development fixture modules in the resolved Metro graph", () => {
  const { root, bundle } = tempBundle(
    "const mode = 'real-ready';",
    [
      "/src/demo/productionRuntime.ts",
      "/src/demo/uiProductionRuntime.ts",
      "/src/demo/runtime.ts",
      "/src/features/connect/fixtureGateway.ts",
    ],
  );
  try {
    const result = scanProductionBundleDir(bundle);
    assert.ok(
      result.findings.some(
        (entry) => entry.marker === "dependency:/src/demo/runtime.ts",
      ),
    );
    assert.ok(
      result.findings.some(
        (entry) =>
          entry.marker === "dependency:/src/features/connect/fixtureGateway.ts",
      ),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("production bundle gate requires a Metro source map for dependency verification", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-bundle-gate-"));
  const bundle = path.join(root, "bundle");
  fs.mkdirSync(bundle);
  fs.writeFileSync(path.join(bundle, "index.js"), "const mode = 'real-ready';");
  try {
    assert.throws(
      () => scanProductionBundleDir(bundle),
      /no Metro source map/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
