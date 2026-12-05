import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const CLI_PATH = path.join(HERE, "validate-plugin.mjs");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-validate-plugin-cli-"));

function runCliSubprocess(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  fs.writeFileSync(filePath, body, "utf8");
  return filePath;
}

const VALID_V1 = {
  schemaVersion: "sovrel-plugin-v1",
  id: "cli-v1-plugin",
  version: "1.0.0",
  displayName: "CLI V1 Plugin",
  description: "Backward-compatible v1 manifest.",
  entrySlot: "extensions",
  capabilities: ["readonly-panel"],
  panelSummary: "Read-only summary.",
};

const VALID_V2 = {
  schemaVersion: "sovrel-plugin-v2",
  id: "cli-v2-plugin",
  version: "2.1.0",
  displayName: "CLI V2 Plugin",
  description: "Full v2 plugin manifest.",
  entrySlot: "collab",
  capabilities: ["prompt-templates", "status-widgets", "links-group"],
  promptTemplates: [
    {
      id: "review-diff",
      title: "Review Diff",
      prompt: "Inspect changed files.\nReport concrete bugs.",
    },
  ],
  statusWidgets: [
    {
      id: "swarm-hud",
      title: "Swarm HUD",
      source: "swarm-summary",
    },
  ],
  links: [
    {
      label: "Runbook",
      url: "https://runbooks.example.com",
    },
  ],
};

test("validates v1 file and v2 directory with exit code 0 and clear human output", () => {
  const v1File = writeJson(path.join(tempRoot, "v1-single", "manifest.json"), VALID_V1);
  const res1 = runCliSubprocess([v1File]);
  assert.equal(res1.status, 0, res1.stderr);
  assert.match(res1.stdout, /\[validate-plugin\] OK/);
  assert.match(res1.stdout, /id: cli-v1-plugin/);
  assert.match(res1.stdout, /schemaVersion: sovrel-plugin-v1/);
  assert.match(res1.stdout, /entrySlot: extensions/);
  assert.match(res1.stdout, /capabilities: readonly-panel/);

  const v2Dir = path.join(tempRoot, "v2-dir");
  writeJson(path.join(v2Dir, "plugin.json"), VALID_V2);
  const res2 = runCliSubprocess([v2Dir]);
  assert.equal(res2.status, 0, res2.stderr);
  assert.match(res2.stdout, /id: cli-v2-plugin/);
  assert.match(res2.stdout, /schemaVersion: sovrel-plugin-v2/);
});

test("supports --json structured output on valid and invalid manifests", () => {
  const v2Dir = path.join(tempRoot, "json-ok-dir");
  writeJson(path.join(v2Dir, "plugin.json"), VALID_V2);
  const ok = runCliSubprocess([v2Dir, "--json"]);
  assert.equal(ok.status, 0, ok.stderr);
  const okJson = JSON.parse(ok.stdout);
  assert.equal(okJson.valid, true);
  assert.equal(okJson.plugin.id, "cli-v2-plugin");
  assert.equal(okJson.plugin.promptTemplates[0].targetProvider, "any");
  assert.deepEqual(okJson.errors, []);

  // v1 using v2 capability -> exit 1 with v2_feature_requires_v2_schema
  const badV1 = writeJson(path.join(tempRoot, "bad-v1", "plugin.json"), {
    ...VALID_V1,
    capabilities: ["prompt-templates"],
  });
  const fail1 = runCliSubprocess([badV1, "--json"]);
  assert.equal(fail1.status, 1);
  const fail1Json = JSON.parse(fail1.stdout);
  assert.equal(fail1Json.valid, false);
  assert.equal(fail1Json.plugin, undefined);
  assert.ok(fail1Json.errors.some((e) => e.code === "v2_feature_requires_v2_schema"));
  assert.equal(fail1.stdout.includes(tempRoot), false);

  // Unsafe javascript: URL in links-group -> exit 1 with invalid_links_group
  const badLink = writeJson(path.join(tempRoot, "bad-link", "plugin.json"), {
    ...VALID_V2,
    links: [{ label: "XSS", url: "javascript:alert(1)" }],
  });
  const fail2 = runCliSubprocess([badLink, "--json"]);
  assert.equal(fail2.status, 1);
  const fail2Json = JSON.parse(fail2.stdout);
  assert.equal(fail2Json.valid, false);
  assert.ok(fail2Json.errors.some((e) => e.path === "links[0].url" && e.code === "invalid_links_group"));
});

test("fails closed with exit code 1 on missing file, invalid JSON, > 16 KiB, and symlinks", () => {
  const missing = runCliSubprocess([path.join(tempRoot, "nonexistent-dir"), "--json"]);
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).errors[0].code, "manifest_missing");
  assert.equal(missing.stdout.includes(tempRoot), false);

  const badJsonFile = writeJson(path.join(tempRoot, "syntax-err", "plugin.json"), "{ not json");
  const badJson = runCliSubprocess([badJsonFile, "--json"]);
  assert.equal(badJson.status, 1);
  assert.equal(JSON.parse(badJson.stdout).errors[0].code, "invalid_json");

  const hugeFile = writeJson(
    path.join(tempRoot, "too-big", "plugin.json"),
    JSON.stringify({ ...VALID_V1, description: "a".repeat(17_000) }),
  );
  const tooBig = runCliSubprocess([hugeFile, "--json"]);
  assert.equal(tooBig.status, 1);
  assert.equal(JSON.parse(tooBig.stdout).errors[0].code, "manifest_too_large");

  const realTarget = path.join(tempRoot, "symlink-target");
  writeJson(path.join(realTarget, "plugin.json"), VALID_V2);
  const linkedDir = path.join(tempRoot, "symlink-dir");
  let createdLink = false;
  try {
    fs.symlinkSync(realTarget, linkedDir, process.platform === "win32" ? "junction" : "dir");
    createdLink = true;
  } catch {
    /* skip if platform restricts symlinks */
  }
  if (createdLink) {
    const symRes = runCliSubprocess([linkedDir, "--json"]);
    assert.equal(symRes.status, 1);
    assert.equal(JSON.parse(symRes.stdout).errors[0].code, "symlink_escape");
    assert.equal(symRes.stdout.includes(tempRoot), false);
  }
});

test("returns exit code 2 on CLI argument usage errors", () => {
  assert.equal(runCliSubprocess([]).status, 2);
  assert.equal(runCliSubprocess(["--unknown-flag"]).status, 2);
  assert.equal(runCliSubprocess(["a.json", "b.json"]).status, 2);
});

test("validates the full v2 example extracted from docs/PLUGINS.md via CLI", () => {
  const doc = fs.readFileSync(path.join(REPO_ROOT, "docs", "PLUGINS.md"), "utf8");
  const match = doc.match(/```json\r?\n([\s\S]*?)\r?\n```/);
  assert.ok(match && match[1]);
  const docFile = writeJson(path.join(tempRoot, "doc-example", "plugin.json"), match[1]);
  const res = runCliSubprocess([docFile, "--json"]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const body = JSON.parse(res.stdout);
  assert.equal(body.valid, true);
  assert.equal(body.plugin.id, "ops-workbench-starter");
});

test.after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});
