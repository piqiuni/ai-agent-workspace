import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-plugins-control-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "plugins-control-test-secret";

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { CSRF_COOKIE, CSRF_HEADER, createCsrfToken, csrfProtection } = await import("../src/csrf.js");
const { createPluginsRouter } = await import("../src/routes/plugins.js");
const { PLUGIN_CREATION_SAMPLE, buildPluginCreationPrompt } = await import(
  "../src/plugins/creationPrompt.js"
);
const { validatePluginPayload } = await import("../src/plugins/store.js");
const { insertPluginProjectGrant } = await import("../src/db/pluginProjectGrants.js");

const user = db.createUser({
  id: "user-plugin-control",
  username: "plugin-control",
  passwordHash: auth.hashPassword("control-pass-456"),
  role: "member",
});
const sessionToken = auth.createSessionToken(user.id);
const csrfToken = createCsrfToken();

function authedHeaders(base: string): Record<string, string> {
  return {
    Cookie: `ch_session=${sessionToken}; ${CSRF_COOKIE}=${csrfToken}`,
    [CSRF_HEADER]: csrfToken,
    Origin: base,
    "Content-Type": "application/json",
  };
}

function buildTestApp(): express.Express {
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
  app.use("/api", createPluginsRouter({ discoverOptions: { dataDir } }));
  return app;
}

function manifest(id = "control-fixture"): Record<string, unknown> {
  return {
    ...PLUGIN_CREATION_SAMPLE,
    id,
    displayName: "Control Fixture",
    description: "Controlled plugin capability fixture.",
  };
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

test("AI creation prompt is versioned, bounded, secret-free and its sample validates", async () => {
  const { server, url: base } = await listenOnEphemeralPort(() =>
    createServer(buildTestApp()),
  );
  try {
    const response = await fetch(`${base}/api/plugins/control/prompt?entrySlot=collab`, {
      headers: authedHeaders(base),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const payload = await json(response);
    assert.equal(payload.schemaVersion, "sovrel-plugin-creation-prompt-v1");
    assert.deepEqual(payload.supportedSchemas, [
      "sovrel-plugin-v1",
      "sovrel-plugin-v2",
      "sovrel-plugin-v3",
    ]);
    const prompt = String(payload.prompt);
    assert.match(prompt, /sovrel-plugin-v3/);
    assert.match(prompt, /node scripts\/validate-plugin\.mjs/);
    assert.match(prompt, /POST \/api\/plugins\/control\/preview-install/);
    assert.match(prompt, /project\.page\.read/);
    assert.match(prompt, /Do not add scripts, HTML, dynamic imports/);
    assert.equal(prompt.includes(dataDir), false);
    assert.equal(prompt.includes("control-pass-456"), false);
    const sample = payload.sampleManifest as Record<string, unknown>;
    assert.equal(sample.entrySlot, "collab");
    assert.deepEqual(payload.sampleValidation, { valid: true, errors: [] });
    assert.equal(validatePluginPayload(sample).valid, true);
    const generated = buildPluginCreationPrompt();
    assert.equal(generated.sampleValidation.valid, true);
  } finally {
    server.close();
  }
});

test("control snapshot exposes slots, capabilities, installed enablement and project grants", async () => {
  const project = db.insertProject(user.id, "project-control", "Control Project");
  const { server, url: base } = await listenOnEphemeralPort(() =>
    createServer(buildTestApp()),
  );
  try {
    const unauth = await fetch(`${base}/api/plugins/control`);
    assert.equal(unauth.status, 401);

    const response = await fetch(
      `${base}/api/plugins/control?projectId=${project.id}`,
      { headers: authedHeaders(base) },
    );
    assert.equal(response.status, 200);
    const payload = await json(response);
    assert.equal(payload.schemaVersion, "sovrel-plugin-control-v1");
    assert.deepEqual(
      (payload.slots as { id: string }[]).map((slot) => slot.id),
      ["extensions", "collab"],
    );
    const capabilityIds = (payload.capabilities as { id: string }[]).map((entry) => entry.id);
    assert.ok(capabilityIds.includes("readonly-panel"));
    assert.ok(capabilityIds.includes("prompt-templates"));
    assert.ok(capabilityIds.includes("project-quick-actions"));
    assert.deepEqual(payload.authorization, {
      mode: "project-grant",
      projectId: project.id,
      grants: [],
    });
    assert.equal(JSON.stringify(payload).includes(dataDir), false);

    const missing = await fetch(`${base}/api/plugins/control?projectId=missing-project`, {
      headers: authedHeaders(base),
    });
    assert.equal(missing.status, 404);
    assert.equal((await json(missing)).code, "project_not_found");

    const grant = {
      grantId: "grant-control",
      projectId: project.id,
      pluginId: "control-fixture",
      namespace: "control-fixture",
      permissions: ["project.page.read"],
      manifestDigest: "digest",
      status: "active",
      grantedAt: 1,
      revokedAt: null,
      revision: 1,
    };
    insertPluginProjectGrant(db.db, user.id, grant);
    const withGrant = await json(await fetch(
      `${base}/api/plugins/control?projectId=${project.id}`,
      { headers: authedHeaders(base) },
    ));
    const authorization = withGrant.authorization as {
      grants: { grantId: string; permissions: string[] }[];
    };
    assert.equal(authorization.grants[0]?.grantId, grant.grantId);
    assert.deepEqual(authorization.grants[0]?.permissions, ["project.page.read"]);
  } finally {
    server.close();
  }
});

test("preview, digest-bound install, enablement and uninstall stay controlled", async () => {
  const { server, url: base } = await listenOnEphemeralPort(() =>
    createServer(buildTestApp()),
  );
  try {
    const headers = authedHeaders(base);
    const preview = await fetch(`${base}/api/plugins/control/preview-install`, {
      method: "POST",
      headers,
      body: JSON.stringify({ manifest: manifest() }),
    });
    assert.equal(preview.status, 200);
    const previewPayload = await json(preview);
    assert.equal(previewPayload.valid, true);
    assert.equal(previewPayload.canInstall, true);
    assert.equal(previewPayload.requiresOverwrite, false);
    assert.match(String(previewPayload.digest), /^[a-f0-9]{64}$/);

    const invalid = await json(await fetch(`${base}/api/plugins/control/preview-install`, {
      method: "POST",
      headers,
      body: JSON.stringify({ manifest: { ...manifest(), permissions: [] } }),
    }));
    assert.equal(invalid.valid, false);
    assert.equal(invalid.code, "invalid_permissions");

    const before = await json(await fetch(`${base}/api/plugins`, { headers }));
    assert.equal((before.plugins as unknown[]).length, 0);

    const unconfirmed = await fetch(`${base}/api/plugins/control/install`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        manifest: manifest(),
        expectedDigest: previewPayload.digest,
      }),
    });
    assert.equal(unconfirmed.status, 409);
    assert.equal((await json(unconfirmed)).code, "confirmation_required");

    const stale = await fetch(`${base}/api/plugins/control/install`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        manifest: manifest(),
        expectedDigest: "0".repeat(64),
        confirmed: true,
      }),
    });
    assert.equal(stale.status, 409);
    assert.equal((await json(stale)).code, "revision_conflict");

    const installed = await fetch(`${base}/api/plugins/control/install`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        manifest: manifest(),
        expectedDigest: previewPayload.digest,
        confirmed: true,
      }),
    });
    assert.equal(installed.status, 201);
    assert.equal((await json(installed)).plugin.id, "control-fixture");

    const snapshot = await json(await fetch(`${base}/api/plugins/control`, { headers }));
    const summary = (snapshot.installed as { id: string; enabled: boolean }[])
      .find((entry) => entry.id === "control-fixture");
    assert.equal(summary?.enabled, true);

    for (const [action, expected] of ([["disable", false], ["enable", true]] as const)) {
      const response = await fetch(
        `${base}/api/plugins/control/control-fixture/${action}`,
        { method: "POST", headers, body: "{}" },
      );
      assert.equal(response.status, 200);
      const payload = await json(response);
      assert.equal(payload.enabled, expected);
      const next = await json(await fetch(`${base}/api/plugins/control`, { headers }));
      const nextSummary = (next.installed as { id: string; enabled: boolean }[])
        .find((entry) => entry.id === "control-fixture");
      assert.equal(nextSummary?.enabled, expected);
    }

    const duplicate = await json(await fetch(`${base}/api/plugins/control/preview-install`, {
      method: "POST",
      headers,
      body: JSON.stringify({ manifest: manifest() }),
    }));
    assert.equal(duplicate.requiresOverwrite, true);
    assert.equal(duplicate.code, "plugin_already_exists");

    const removed = await fetch(`${base}/api/plugins/control-fixture`, {
      method: "DELETE",
      headers,
    });
    assert.equal(removed.status, 200);
    const after = await json(await fetch(`${base}/api/plugins/control`, { headers }));
    assert.equal((after.installed as unknown[]).length, 0);
  } finally {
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
