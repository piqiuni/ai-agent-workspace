import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-plugins-lifecycle-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "plugins-lifecycle-test-secret";

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { env } = await import("../src/env.js");
const { CSRF_COOKIE, CSRF_HEADER, createCsrfToken, csrfProtection } = await import("../src/csrf.js");
const { MAX_MANIFEST_BYTES, MAX_PLUGIN_DIRS, PLUGIN_SCHEMA_V2 } = await import(
  "../src/plugins/manifestDiscovery.js"
);
const { createPluginsRouter } = await import("../src/routes/plugins.js");

const user = db.createUser({
  id: "user-plugin-lifecycle",
  username: "plugin-lifecycle",
  passwordHash: auth.hashPassword("secret-pass-456"),
  role: "member",
});
const sessionToken = auth.createSessionToken(user.id);
const defaultCsrfToken = createCsrfToken();

function authedHeaders(base: string, withJson = true): Record<string, string> {
  return {
    Cookie: `ch_session=${sessionToken}; ${CSRF_COOKIE}=${defaultCsrfToken}`,
    [CSRF_HEADER]: defaultCsrfToken,
    Origin: base,
    ...(withJson ? { "Content-Type": "application/json" } : {}),
  };
}

function buildTestApp(targetDataDir: string): express.Express {
  const app = express();
  app.use(express.json({ limit: "2mb" }));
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
  app.use(csrfProtection);
  app.use("/api", createPluginsRouter({ discoverOptions: { dataDir: targetDataDir } }));
  return app;
}

function sampleV2Manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: PLUGIN_SCHEMA_V2,
    id: "custom-ops",
    version: "1.0.0",
    displayName: "Custom Ops",
    description: "Custom declarative v2 plugin.",
    entrySlot: "extensions",
    capabilities: ["readonly-panel", "links-group"],
    panelSummary: "Always review before deploy.",
    links: [{ label: "Docs", url: "https://docs.example.com" }],
    ...overrides,
  };
}

function assertNoPathLeak(payload: unknown, forbiddenDirs: string[]): void {
  const text = JSON.stringify(payload);
  for (const dir of forbiddenDirs) {
    assert.equal(text.includes(dir), false, `Response leaked local path: ${dir}`);
  }
}

test("POST /api/plugins/validate is pure in-memory, enforces 16 KiB limit, and validates request envelope", async () => {
  const dryRunDir = path.join(tempRoot, "dry-run-data");
  fs.mkdirSync(dryRunDir, { recursive: true });
  const { server, url: base } = await listenOnEphemeralPort(() =>
    createServer(buildTestApp(dryRunDir)),
  );
  try {
    // Missing manifest property -> 400 invalid_request
    const badEnvelope = await fetch(`${base}/api/plugins/validate`, {
      method: "POST",
      headers: authedHeaders(base),
      body: JSON.stringify({ wrong: true }),
    });
    assert.equal(badEnvelope.status, 400);
    assert.equal(badEnvelope.headers.get("cache-control"), "no-store");
    assert.equal(((await badEnvelope.json()) as { code: string }).code, "invalid_request");

    // Valid manifest -> 200 valid: true
    const okRes = await fetch(`${base}/api/plugins/validate`, {
      method: "POST",
      headers: authedHeaders(base),
      body: JSON.stringify({ manifest: sampleV2Manifest() }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("cache-control"), "no-store");
    const okBody = (await okRes.json()) as { valid: boolean; plugin?: { id: string }; errors: unknown[] };
    assert.equal(okBody.valid, true);
    assert.equal(okBody.plugin?.id, "custom-ops");
    assert.deepEqual(okBody.errors, []);

    // Oversized manifest (> 16 KiB) -> 200 valid: false with manifest_too_large
    const bigRes = await fetch(`${base}/api/plugins/validate`, {
      method: "POST",
      headers: authedHeaders(base),
      body: JSON.stringify({
        manifest: sampleV2Manifest({ panelSummary: "x".repeat(MAX_MANIFEST_BYTES + 128) }),
      }),
    });
    assert.equal(bigRes.status, 200);
    const bigBody = (await bigRes.json()) as {
      valid: boolean;
      errors: Array<{ path: string; code: string }>;
    };
    assert.equal(bigBody.valid, false);
    assert.equal(bigBody.errors[0]?.code, "manifest_too_large");

    // Must not have created plugins directory on disk
    assert.equal(fs.existsSync(path.join(dryRunDir, "plugins")), false);
  } finally {
    server.close();
  }
});

test("POST /api/plugins/install and DELETE /api/plugins/:id handle catalog install, custom install, overwrite, conflicts, and deletion", async () => {
  const lifeDir = path.join(tempRoot, "life-data");
  fs.mkdirSync(lifeDir, { recursive: true });
  const { server, url: base } = await listenOnEphemeralPort(() =>
    createServer(buildTestApp(lifeDir)),
  );
  try {
    // 1. Unknown catalogId -> 404 catalog_not_found
    const missingCat = await fetch(`${base}/api/plugins/install`, {
      method: "POST",
      headers: authedHeaders(base),
      body: JSON.stringify({ catalogId: "does-not-exist" }),
    });
    assert.equal(missingCat.status, 404);
    assert.equal(((await missingCat.json()) as { code: string }).code, "catalog_not_found");

    // 2. Ambiguous envelope (both catalogId & manifest) -> 400 invalid_request
    const bothRes = await fetch(`${base}/api/plugins/install`, {
      method: "POST",
      headers: authedHeaders(base),
      body: JSON.stringify({ catalogId: "incident-runbook", manifest: sampleV2Manifest() }),
    });
    assert.equal(bothRes.status, 400);
    assert.equal(((await bothRes.json()) as { code: string }).code, "invalid_request");

    // 3. Install from built-in catalog -> 201 Created
    const installCat = await fetch(`${base}/api/plugins/install`, {
      method: "POST",
      headers: authedHeaders(base),
      body: JSON.stringify({ catalogId: "incident-runbook" }),
    });
    assert.equal(installCat.status, 201);
    assert.equal(installCat.headers.get("cache-control"), "no-store");
    const catBody = (await installCat.json()) as { plugin: { id: string }; overwritten: boolean };
    assert.equal(catBody.plugin.id, "incident-runbook");
    assert.equal(catBody.overwritten, false);

    // No leftover atomic temp files
    const installedDir = path.join(lifeDir, "plugins", "incident-runbook");
    assert.deepEqual(fs.readdirSync(installedDir), ["plugin.json"]);

    // GET /api/plugins now reflects installed: true
    const disc1 = (await (
      await fetch(`${base}/api/plugins`, { headers: { Cookie: `ch_session=${sessionToken}` } })
    ).json()) as { plugins: Array<{ id: string }>; catalog: Array<{ id: string; installed: boolean }> };
    assert.deepEqual(disc1.plugins.map((p) => p.id), ["incident-runbook"]);
    assert.equal(disc1.catalog.find((c) => c.id === "incident-runbook")?.installed, true);

    // 4. Re-install without overwrite -> 409 plugin_already_exists
    const conflict = await fetch(`${base}/api/plugins/install`, {
      method: "POST",
      headers: authedHeaders(base),
      body: JSON.stringify({ catalogId: "incident-runbook" }),
    });
    assert.equal(conflict.status, 409);
    const conflictBody = (await conflict.json()) as { code: string; id: string };
    assert.equal(conflictBody.code, "plugin_already_exists");
    assert.equal(conflictBody.id, "incident-runbook");

    // 5. Re-install with overwrite: true -> 201 overwritten: true
    const overwriteRes = await fetch(`${base}/api/plugins/install`, {
      method: "POST",
      headers: authedHeaders(base),
      body: JSON.stringify({ catalogId: "incident-runbook", overwrite: true }),
    });
    assert.equal(overwriteRes.status, 201);
    assert.equal(((await overwriteRes.json()) as { overwritten: boolean }).overwritten, true);

    // 6. Cross-directory duplicate ID conflict must be rejected EVEN with overwrite: true
    const alienDir = path.join(lifeDir, "plugins", "legacy-folder");
    fs.mkdirSync(alienDir, { recursive: true });
    fs.writeFileSync(
      path.join(alienDir, "plugin.json"),
      JSON.stringify(sampleV2Manifest({ id: "custom-ops" }), null, 2),
      "utf8",
    );
    const crossDirConflict = await fetch(`${base}/api/plugins/install`, {
      method: "POST",
      headers: authedHeaders(base),
      body: JSON.stringify({ manifest: sampleV2Manifest({ id: "custom-ops" }), overwrite: true }),
    });
    assert.equal(crossDirConflict.status, 409);
    const crossBody = (await crossDirConflict.json()) as { code: string; id: string };
    assert.equal(crossBody.code, "plugin_already_exists");
    assert.equal(crossBody.id, "custom-ops");
    assertNoPathLeak(crossBody, [tempRoot, lifeDir]);

    // 7. Reserved/invalid IDs rejected on install and delete
    const reservedInstall = await fetch(`${base}/api/plugins/install`, {
      method: "POST",
      headers: authedHeaders(base),
      body: JSON.stringify({ manifest: sampleV2Manifest({ id: "sessions" }) }),
    });
    assert.equal(reservedInstall.status, 400);
    const reservedBody = (await reservedInstall.json()) as {
      code: string;
      errors: Array<{ code: string }>;
    };
    assert.equal(reservedBody.code, "invalid_manifest");
    assert.equal(reservedBody.errors[0]?.code, "reserved_id");

    for (const badId of ["sessions", "orchestrate", "..%2Fetc", "UPPER", "a"]) {
      const badDel = await fetch(`${base}/api/plugins/${badId}`, {
        method: "DELETE",
        headers: authedHeaders(base, false),
      });
      assert.equal(badDel.status, 400, `Expected 400 for DELETE /api/plugins/${badId}`);
      const badDelBody = (await badDel.json()) as { code: string };
      assert.equal(badDelBody.code, "invalid_id");
      assertNoPathLeak(badDelBody, [tempRoot, lifeDir]);
    }

    // 8. Delete installed plugin -> 200 { deleted: true, id }
    const delOk = await fetch(`${base}/api/plugins/incident-runbook`, {
      method: "DELETE",
      headers: authedHeaders(base, false),
    });
    assert.equal(delOk.status, 200);
    assert.equal(delOk.headers.get("cache-control"), "no-store");
    assert.deepEqual(await delOk.json(), { deleted: true, id: "incident-runbook" });
    assert.equal(fs.existsSync(installedDir), false);

    // Deleting again -> 404 plugin_not_found
    const delMissing = await fetch(`${base}/api/plugins/incident-runbook`, {
      method: "DELETE",
      headers: authedHeaders(base, false),
    });
    assert.equal(delMissing.status, 404);
    assert.equal(((await delMissing.json()) as { code: string }).code, "plugin_not_found");

    // Optional built-in `meetings` plugin defaults OFF and supports enable/disable without disk install
    const { pluginEnabled } = await import("../src/plugins/control.js");
    assert.equal(pluginEnabled({}, "meetings"), false);
    const enableMeetings = await fetch(`${base}/api/plugins/control/meetings/enable`, {
      method: "POST",
      headers: authedHeaders(base),
      body: JSON.stringify({}),
    });
    assert.equal(enableMeetings.status, 200);
    const enabledBody = (await enableMeetings.json()) as {
      enabled: boolean;
      preferences: Record<string, boolean>;
    };
    assert.equal(enabledBody.enabled, true);
    assert.equal(pluginEnabled(enabledBody.preferences, "meetings"), true);

    const disableMeetings = await fetch(`${base}/api/plugins/control/meetings/disable`, {
      method: "POST",
      headers: authedHeaders(base),
      body: JSON.stringify({}),
    });
    assert.equal(disableMeetings.status, 200);
    const disabledBody = (await disableMeetings.json()) as {
      enabled: boolean;
      preferences: Record<string, boolean>;
    };
    assert.equal(disabledBody.enabled, false);
    assert.equal(pluginEnabled(disabledBody.preferences, "meetings"), false);
  } finally {
    server.close();
  }
});

test("64-directory capacity limit blocks new installs (409) while still permitting overwrite of existing plugin", async () => {
  const capDir = path.join(tempRoot, "cap-install-data");
  const pluginsRoot = path.join(capDir, "plugins");
  fs.mkdirSync(pluginsRoot, { recursive: true });
  for (let i = 1; i <= MAX_PLUGIN_DIRS; i += 1) {
    const slug = `cap-${String(i).padStart(3, "0")}`;
    const dir = path.join(pluginsRoot, slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "plugin.json"),
      JSON.stringify(sampleV2Manifest({ id: slug, displayName: `Cap ${i}` })),
      "utf8",
    );
  }

  const { server, url: base } = await listenOnEphemeralPort(() =>
    createServer(buildTestApp(capDir)),
  );
  try {
    const blocked = await fetch(`${base}/api/plugins/install`, {
      method: "POST",
      headers: authedHeaders(base),
      body: JSON.stringify({ manifest: sampleV2Manifest({ id: "cap-overflow" }) }),
    });
    assert.equal(blocked.status, 409);
    assert.equal(((await blocked.json()) as { code: string }).code, "directory_limit_exceeded");

    const overwriteExisting = await fetch(`${base}/api/plugins/install`, {
      method: "POST",
      headers: authedHeaders(base),
      body: JSON.stringify({
        manifest: sampleV2Manifest({ id: "cap-001", version: "1.1.0" }),
        overwrite: true,
      }),
    });
    assert.equal(overwriteExisting.status, 201);
    assert.equal(((await overwriteExisting.json()) as { overwritten: boolean }).overwritten, true);
  } finally {
    server.close();
  }
});

test("symlink escape fences reject symlinked plugin dirs on install and delete without touching outside targets", async () => {
  const symDir = path.join(tempRoot, "symlink-fence-data");
  const pluginsRoot = path.join(symDir, "plugins");
  fs.mkdirSync(pluginsRoot, { recursive: true });
  const outsideTarget = path.join(tempRoot, "outside-victim");
  fs.mkdirSync(outsideTarget, { recursive: true });
  const canaryFile = path.join(outsideTarget, "canary.txt");
  fs.writeFileSync(canaryFile, "keep-me", "utf8");

  let createdDirLink = false;
  try {
    fs.symlinkSync(
      outsideTarget,
      path.join(pluginsRoot, "linked-plugin"),
      process.platform === "win32" ? "junction" : "dir",
    );
    createdDirLink = true;
  } catch {
    /* skip if platform denies symlink/junction */
  }

  const { server, url: base } = await listenOnEphemeralPort(() =>
    createServer(buildTestApp(symDir)),
  );
  try {
    if (createdDirLink) {
      const installEscape = await fetch(`${base}/api/plugins/install`, {
        method: "POST",
        headers: authedHeaders(base),
        body: JSON.stringify({
          manifest: sampleV2Manifest({ id: "linked-plugin" }),
          overwrite: true,
        }),
      });
      assert.equal(installEscape.status, 400);
      const installErr = (await installEscape.json()) as { code: string };
      assert.equal(installErr.code, "symlink_escape");
      assertNoPathLeak(installErr, [tempRoot, symDir, outsideTarget]);

      const deleteEscape = await fetch(`${base}/api/plugins/linked-plugin`, {
        method: "DELETE",
        headers: authedHeaders(base, false),
      });
      assert.equal(deleteEscape.status, 400);
      const deleteErr = (await deleteEscape.json()) as { code: string };
      assert.equal(deleteErr.code, "symlink_escape");
      assertNoPathLeak(deleteErr, [tempRoot, symDir, outsideTarget]);
      assert.equal(fs.readFileSync(canaryFile, "utf8"), "keep-me");
    }

    // Nested symlink inside a regular plugin directory must also block DELETE
    const nestedDir = path.join(pluginsRoot, "nested-sym");
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(
      path.join(nestedDir, "plugin.json"),
      JSON.stringify(sampleV2Manifest({ id: "nested-sym" })),
      "utf8",
    );
    let createdNestedLink = false;
    try {
      fs.symlinkSync(
        outsideTarget,
        path.join(nestedDir, "escape"),
        process.platform === "win32" ? "junction" : "dir",
      );
      createdNestedLink = true;
    } catch {
      /* ignore */
    }
    if (createdNestedLink) {
      const nestedDel = await fetch(`${base}/api/plugins/nested-sym`, {
        method: "DELETE",
        headers: authedHeaders(base, false),
      });
      assert.equal(nestedDel.status, 400);
      assert.equal(((await nestedDel.json()) as { code: string }).code, "symlink_escape");
      assert.equal(fs.readFileSync(canaryFile, "utf8"), "keep-me");
    }
  } finally {
    server.close();
  }
});

test("remote-secure mode enforces requireUser and CSRF on validate, install, and delete", async () => {
  const csrfDir = path.join(tempRoot, "csrf-data");
  fs.mkdirSync(csrfDir, { recursive: true });
  const prevMode = env.remoteSecurityMode;
  env.remoteSecurityMode = "remote-secure";
  const csrfToken = createCsrfToken();

  const { server, url: base } = await listenOnEphemeralPort(() =>
    createServer(buildTestApp(csrfDir)),
  );
  try {
    // Unauthenticated -> 401 on all endpoints
    assert.equal((await fetch(`${base}/api/plugins`)).status, 401);
    assert.equal(
      (
        await fetch(`${base}/api/plugins/validate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ manifest: sampleV2Manifest() }),
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${base}/api/plugins/install`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ catalogId: "incident-runbook" }),
        })
      ).status,
      401,
    );
    assert.equal(
      (await fetch(`${base}/api/plugins/incident-runbook`, { method: "DELETE" })).status,
      401,
    );

    // Missing CSRF token -> 403 csrf_token_invalid
    for (const req of [
      {
        url: `${base}/api/plugins/validate`,
        method: "POST",
        body: JSON.stringify({ manifest: sampleV2Manifest() }),
      },
      {
        url: `${base}/api/plugins/install`,
        method: "POST",
        body: JSON.stringify({ catalogId: "incident-runbook" }),
      },
      { url: `${base}/api/plugins/incident-runbook`, method: "DELETE" },
    ]) {
      const blocked = await fetch(req.url, {
        method: req.method,
        headers: {
          Cookie: `ch_session=${sessionToken}`,
          "Content-Type": "application/json",
        },
        ...(req.body ? { body: req.body } : {}),
      });
      assert.equal(blocked.status, 403, `Missing CSRF should block ${req.method} ${req.url}`);
      assert.equal(((await blocked.json()) as { code: string }).code, "csrf_token_invalid");
    }

    // Cross-origin -> 403 csrf_origin_rejected
    const crossOrigin = await fetch(`${base}/api/plugins/install`, {
      method: "POST",
      headers: {
        Cookie: `ch_session=${sessionToken}; ${CSRF_COOKIE}=${csrfToken}`,
        [CSRF_HEADER]: csrfToken,
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ catalogId: "incident-runbook" }),
    });
    assert.equal(crossOrigin.status, 403);
    assert.equal(((await crossOrigin.json()) as { code: string }).code, "csrf_origin_rejected");

    // Valid double-submit CSRF + same origin -> succeeds for validate, install, delete
    const validHeaders = {
      Cookie: `ch_session=${sessionToken}; ${CSRF_COOKIE}=${csrfToken}`,
      [CSRF_HEADER]: csrfToken,
      Origin: base,
      "Content-Type": "application/json",
    };
    const vRes = await fetch(`${base}/api/plugins/validate`, {
      method: "POST",
      headers: validHeaders,
      body: JSON.stringify({ manifest: sampleV2Manifest() }),
    });
    assert.equal(vRes.status, 200);

    const iRes = await fetch(`${base}/api/plugins/install`, {
      method: "POST",
      headers: validHeaders,
      body: JSON.stringify({ catalogId: "incident-runbook" }),
    });
    assert.equal(iRes.status, 201);

    const dRes = await fetch(`${base}/api/plugins/incident-runbook`, {
      method: "DELETE",
      headers: validHeaders,
    });
    assert.equal(dRes.status, 200);
  } finally {
    env.remoteSecurityMode = prevMode;
    server.close();
  }
});

test.after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* Windows SQLite lock on hub.db is released on process exit */
  }
});
