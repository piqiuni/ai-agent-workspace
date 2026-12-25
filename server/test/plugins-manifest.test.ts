import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import express, { type Request } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-plugins-manifest-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "plugins-manifest-test-secret";

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const {
  MAX_MANIFEST_BYTES,
  MAX_PLUGIN_DIRS,
  PLUGIN_SCHEMA_V1,
  PLUGIN_SCHEMA_V2,
  PLUGIN_SCHEMA_V3,
  SUPPORTED_PLUGIN_SCHEMAS,
  discoverLocalPlugins,
} = await import("../src/plugins/manifestDiscovery.js");
const { createPluginsRouter } = await import("../src/routes/plugins.js");

function writePlugin(
  rootDataDir: string,
  dirName: string,
  content: Record<string, unknown> | string,
): string {
  const dir = path.join(rootDataDir, "plugins", dirName);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "plugin.json");
  const body = typeof content === "string" ? content : JSON.stringify(content, null, 2);
  fs.writeFileSync(file, body, "utf8");
  return file;
}

function validV1Manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: PLUGIN_SCHEMA_V1,
    id: "team-runbook",
    version: "1.2.3",
    displayName: "Team Runbook",
    description: "Read-only incident links and quick workspace jump.",
    entrySlot: "extensions",
    capabilities: ["readonly-panel", "external-link", "quick-action"],
    panelSummary: "Always verify workspace status before dispatch.",
    externalUrl: "https://docs.example.com/runbook",
    externalLabel: "Open Runbook",
    quickAction: "open-orchestrate",
    quickActionLabel: "Go to Orchestrate",
    ...overrides,
  };
}

test("missing plugins directory returns empty list, v3 catalog, and does not auto-create it", () => {
  const emptyDataDir = path.join(tempRoot, "empty-data");
  fs.mkdirSync(emptyDataDir, { recursive: true });
  const res = discoverLocalPlugins({ dataDir: emptyDataDir, now: 1_700_000_000_000 });
  assert.equal(res.schemaVersion, PLUGIN_SCHEMA_V3);
  assert.deepEqual(res.supportedSchemas, SUPPORTED_PLUGIN_SCHEMAS);
  assert.deepEqual(res.plugins, []);
  assert.deepEqual(res.diagnostics, []);
  assert.equal(res.catalog.length, 9);
  assert.ok(res.catalog.every((entry) => entry.installed === false));
  assert.equal(fs.existsSync(path.join(emptyDataDir, "plugins")), false);
});

test("valid v1 manifests load cleanly with empty v2 arrays while malicious manifests fail closed", () => {
  const scanDataDir = path.join(tempRoot, "scan-data");
  fs.mkdirSync(path.join(scanDataDir, "plugins"), { recursive: true });

  // 1. Valid v1 plugin
  writePlugin(scanDataDir, "alpha-runbook", validV1Manifest());

  // 2. Valid collab-slot v1 plugin
  writePlugin(
    scanDataDir,
    "beta-collab-note",
    validV1Manifest({
      id: "collab-guide",
      displayName: "Collab Guide",
      entrySlot: "collab",
      capabilities: ["readonly-panel"],
      externalUrl: undefined,
      externalLabel: undefined,
      quickAction: undefined,
      quickActionLabel: undefined,
    }),
  );

  // 3. Path traversal in directory name
  writePlugin(scanDataDir, "bad..dir", validV1Manifest({ id: "bad-dir-id" }));

  // 4. Unknown top-level field (e.g. script injection attempt)
  writePlugin(
    scanDataDir,
    "unknown-field-dir",
    validV1Manifest({ id: "unknown-field-id", entryScript: "./evil.js" }),
  );

  // 5. Unknown capability
  writePlugin(
    scanDataDir,
    "unknown-cap-dir",
    validV1Manifest({ id: "unknown-cap-id", capabilities: ["shell-exec"] }),
  );

  // 6. Built-in reserved ID conflict
  writePlugin(
    scanDataDir,
    "reserved-sessions-dir",
    validV1Manifest({ id: "sessions" }),
  );

  // 7. Duplicate IDs across two directories (both must be rejected!)
  writePlugin(scanDataDir, "dup-one", validV1Manifest({ id: "dup-plugin" }));
  writePlugin(scanDataDir, "dup-two", validV1Manifest({ id: "dup-plugin" }));

  // 8. Unsafe externalUrl protocols
  writePlugin(
    scanDataDir,
    "js-url-dir",
    validV1Manifest({ id: "js-url-id", externalUrl: "javascript:alert(1)" }),
  );
  writePlugin(
    scanDataDir,
    "file-url-dir",
    validV1Manifest({ id: "file-url-id", externalUrl: "file:///etc/passwd" }),
  );
  writePlugin(
    scanDataDir,
    "http-url-dir",
    validV1Manifest({ id: "http-url-id", externalUrl: "http://example.com" }),
  );

  // 9. Disallowed quickAction
  writePlugin(
    scanDataDir,
    "bad-action-dir",
    validV1Manifest({ id: "bad-action-id", quickAction: "exec-shell" }),
  );

  // 10. Oversized manifest (> 16 KiB)
  const hugePadding = "x".repeat(MAX_MANIFEST_BYTES + 256);
  writePlugin(
    scanDataDir,
    "too-large-dir",
    JSON.stringify({ ...validV1Manifest({ id: "too-large-id" }), description: hugePadding }),
  );

  // 11. Non-regular plugin.json (directory instead of file)
  fs.mkdirSync(path.join(scanDataDir, "plugins", "dir-as-manifest", "plugin.json"), {
    recursive: true,
  });

  // 12. Symlink escape (best effort on platforms allowing symlinks/junctions)
  const outsideDir = path.join(tempRoot, "outside-secret");
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(
    path.join(outsideDir, "plugin.json"),
    JSON.stringify(validV1Manifest({ id: "escaped-id" })),
    "utf8",
  );
  let createdSymlink = false;
  try {
    fs.symlinkSync(
      outsideDir,
      path.join(scanDataDir, "plugins", "symlink-escape-dir"),
      process.platform === "win32" ? "junction" : "dir",
    );
    createdSymlink = true;
  } catch {
    /* ignore if OS denies symlink creation */
  }

  const result = discoverLocalPlugins({ dataDir: scanDataDir, now: 1_700_000_000_123 });
  assert.deepEqual(
    result.plugins.map((p) => p.id),
    ["collab-guide", "team-runbook"],
  );
  for (const plugin of result.plugins) {
    assert.equal(plugin.schemaVersion, PLUGIN_SCHEMA_V1);
    assert.deepEqual(plugin.promptTemplates, []);
    assert.deepEqual(plugin.workflowPresets, []);
    assert.deepEqual(plugin.statusWidgets, []);
    assert.deepEqual(plugin.links, []);
  }

  const codesByDir = new Map<string, string[]>();
  for (const diag of result.diagnostics) {
    const list = codesByDir.get(diag.dirName) ?? [];
    list.push(diag.code);
    codesByDir.set(diag.dirName, list);
    assert.equal(diag.detail.includes(tempRoot), false);
    assert.equal(diag.detail.includes(scanDataDir), false);
    assert.equal(diag.dirName.includes(path.sep), false);
  }

  assert.deepEqual(codesByDir.get("bad..dir"), ["invalid_directory_name"]);
  assert.deepEqual(codesByDir.get("unknown-field-dir"), ["unknown_field"]);
  assert.deepEqual(codesByDir.get("unknown-cap-dir"), ["unknown_capability"]);
  assert.deepEqual(codesByDir.get("reserved-sessions-dir"), ["reserved_id"]);
  assert.deepEqual(codesByDir.get("dup-one"), ["duplicate_id"]);
  assert.deepEqual(codesByDir.get("dup-two"), ["duplicate_id"]);
  assert.deepEqual(codesByDir.get("js-url-dir"), ["invalid_external_url"]);
  assert.deepEqual(codesByDir.get("file-url-dir"), ["invalid_external_url"]);
  assert.deepEqual(codesByDir.get("http-url-dir"), ["invalid_external_url"]);
  assert.deepEqual(codesByDir.get("bad-action-dir"), ["invalid_quick_action"]);
  assert.deepEqual(codesByDir.get("too-large-dir"), ["manifest_too_large"]);
  assert.deepEqual(codesByDir.get("dir-as-manifest"), ["not_regular_file"]);
  if (createdSymlink) {
    assert.deepEqual(codesByDir.get("symlink-escape-dir"), ["symlink_escape"]);
  }
});

test("directory scan cap enforces maximum of 64 directories", () => {
  const capDataDir = path.join(tempRoot, "cap-data");
  fs.mkdirSync(path.join(capDataDir, "plugins"), { recursive: true });
  for (let i = 1; i <= MAX_PLUGIN_DIRS + 5; i += 1) {
    const slug = `plugin-${String(i).padStart(3, "0")}`;
    writePlugin(
      capDataDir,
      slug,
      validV1Manifest({
        id: slug,
        displayName: `Plugin ${i}`,
        capabilities: ["readonly-panel"],
        externalUrl: undefined,
        externalLabel: undefined,
        quickAction: undefined,
        quickActionLabel: undefined,
      }),
    );
  }
  const result = discoverLocalPlugins({ dataDir: capDataDir });
  assert.equal(result.plugins.length, MAX_PLUGIN_DIRS);
  assert.ok(
    result.diagnostics.some(
      (diag) => diag.dirName === "<root>" && diag.code === "directory_limit_exceeded",
    ),
  );
});

test("GET /api/plugins requires auth, sends Cache-Control: no-store, and returns v3 discovery payload", async () => {
  const user = db.createUser({
    id: "user-plugin-tester",
    username: "plugin-tester",
    passwordHash: auth.hashPassword("secret-pass-123"),
    role: "member",
  });
  const token = auth.createSessionToken(user.id);

  const routeDataDir = path.join(tempRoot, "route-data");
  writePlugin(routeDataDir, "one", validV1Manifest({ id: "route-plugin" }));

  const app = express();
  app.use((req: Request, _res, next) => {
    const header = req.headers.cookie ?? "";
    const cookies: Record<string, string> = {};
    for (const part of header.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) cookies[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
    (req as Request & { cookies: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use("/api", createPluginsRouter({ discoverOptions: { dataDir: routeDataDir } }));

  const { server, url: base } = await listenOnEphemeralPort(() => createServer(app));
  try {
    const unauth = await fetch(`${base}/api/plugins`);
    assert.equal(unauth.status, 401);

    const authed = await fetch(`${base}/api/plugins`, {
      headers: { Cookie: `ch_session=${token}` },
    });
    assert.equal(authed.status, 200);
    assert.equal(authed.headers.get("cache-control"), "no-store");
    const body = (await authed.json()) as {
      schemaVersion: string;
      supportedSchemas: string[];
      plugins: Array<{ id: string }>;
      catalog: Array<{ id: string; installed: boolean }>;
    };
    assert.equal(body.schemaVersion, PLUGIN_SCHEMA_V3);
    assert.deepEqual(body.supportedSchemas, SUPPORTED_PLUGIN_SCHEMAS);
    assert.deepEqual(
      body.plugins.map((p) => p.id),
      ["route-plugin"],
    );
    assert.equal(body.catalog.length, 9);

    const postAttempt = await fetch(`${base}/api/plugins`, {
      method: "POST",
      headers: { Cookie: `ch_session=${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ id: "injected" }),
    });
    assert.equal(postAttempt.status, 404);
  } finally {
    server.close();
  }
});

test("static security audit: all plugin modules, routes, and CLI contain zero code-execution, remote fetch, or secret-store paths", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const files = [
    { file: path.resolve(here, "../src/plugins/types.ts"), maxLines: 800 },
    { file: path.resolve(here, "../src/plugins/schema.ts"), maxLines: 800 },
    { file: path.resolve(here, "../src/plugins/projectExtensions.ts"), maxLines: 800 },
    { file: path.resolve(here, "../src/plugins/projectAccess.ts"), maxLines: 800 },
    { file: path.resolve(here, "../src/plugins/pluginCompatibility.ts"), maxLines: 800 },
    { file: path.resolve(here, "../src/plugins/starterCatalog.ts"), maxLines: 650 },
    { file: path.resolve(here, "../src/plugins/starterCatalogData.ts"), maxLines: 650 },
    { file: path.resolve(here, "../src/plugins/manifestDiscovery.ts"), maxLines: 650 },
    { file: path.resolve(here, "../src/plugins/store.ts"), maxLines: 650 },
    { file: path.resolve(here, "../src/routes/plugins.ts"), maxLines: 650 },
    { file: path.resolve(here, "../../scripts/validate-plugin.mjs"), maxLines: 400 },
  ];
  const forbiddenPatterns = [
    /\beval\s*\(/,
    /\bnew\s+Function\b/,
    /\bimport\s*\(/,
    /\brequire\s*\(/,
    /child_process/,
    /\bfetch\s*\(/,
    /secret\.key/,
    /secretBundle/i,
    /WebAssembly/,
  ];
  for (const { file, maxLines } of files) {
    const source = fs.readFileSync(file, "utf8");
    const lineCount = source.replace(/\r\n/g, "\n").trimEnd().split("\n").length;
    assert.ok(
      lineCount <= maxLines,
      `${path.basename(file)} has ${lineCount} lines, must be <= ${maxLines}`,
    );
    const codeOnly = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    for (const pattern of forbiddenPatterns) {
      assert.equal(
        pattern.test(codeOnly),
        false,
        `${path.basename(file)} must not match forbidden pattern ${pattern}`,
      );
    }
  }
});

test.after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* Windows SQLite lock on hub.db is released on process exit */
  }
});
