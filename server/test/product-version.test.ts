import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;
const repo = path.resolve(import.meta.dirname, "..", "..");

test("product version normalization trims and rejects unsafe values", async () => {
  const { normalizeProductVersion } = await import(distModule("productVersion.js"));

  assert.equal(normalizeProductVersion(" 0.1.12 "), "0.1.12");
  assert.equal(normalizeProductVersion("1.2.3-beta.1"), "1.2.3-beta.1");
  assert.equal(normalizeProductVersion(""), null);
  assert.equal(normalizeProductVersion("   "), null);
  assert.equal(normalizeProductVersion("0.1.12 extra"), null);
  assert.equal(normalizeProductVersion("0.1.12\n0.1.13"), null);
  assert.equal(normalizeProductVersion("x".repeat(65)), null);
  assert.equal(normalizeProductVersion(42), null);
  assert.equal(normalizeProductVersion(null), null);
});

test("version descriptors are read without trusting path or payload shape", async () => {
  const { readProductVersionFile } = await import(distModule("productVersion.js"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "product-version-test-"));
  try {
    const bundled = path.join(dir, "version.json");
    fs.writeFileSync(bundled, `${JSON.stringify({ version: "0.1.12" })}\n`);
    assert.equal(readProductVersionFile(bundled), "0.1.12");

    const repository = path.join(dir, "package.json");
    fs.writeFileSync(repository, `${JSON.stringify({ name: "x", version: " 2.0.0 " })}\n`);
    assert.equal(readProductVersionFile(repository), "2.0.0");

    fs.writeFileSync(bundled, "not json");
    assert.equal(readProductVersionFile(bundled), null);

    fs.writeFileSync(bundled, `${JSON.stringify({ version: "" })}\n`);
    assert.equal(readProductVersionFile(bundled), null);

    assert.equal(readProductVersionFile(path.join(dir, "missing.json")), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit CODEX_HUB_VERSION wins over repository metadata", async () => {
  const { productVersion } = await import(distModule("productVersion.js"));
  const previous = process.env.CODEX_HUB_VERSION;
  try {
    process.env.CODEX_HUB_VERSION = " 9.9.9 ";
    assert.equal(productVersion(), "9.9.9");

    process.env.CODEX_HUB_VERSION = "not a version";
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(repo, "package.json"), "utf8"),
    ) as { version: string };
    assert.equal(productVersion(), packageJson.version);
  } finally {
    if (previous === undefined) delete process.env.CODEX_HUB_VERSION;
    else process.env.CODEX_HUB_VERSION = previous;
  }
});

test("repository package.json is the development fallback", async () => {
  const { productVersion } = await import(distModule("productVersion.js"));
  const previous = process.env.CODEX_HUB_VERSION;
  try {
    delete process.env.CODEX_HUB_VERSION;
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(repo, "package.json"), "utf8"),
    ) as { version: string };
    assert.equal(productVersion(), packageJson.version);
    assert.notEqual(productVersion(), "0.1.5");
  } finally {
    if (previous !== undefined) process.env.CODEX_HUB_VERSION = previous;
  }
});
