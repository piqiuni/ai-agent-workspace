import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import test from "node:test";
import express, { type Request } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-extension-api-"));
process.env.CODEX_HUB_DATA = root;
process.env.CODEX_HUB_SECRET = "project-extension-test-secret";
const database = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { csrfProtection, createCsrfToken, CSRF_COOKIE, CSRF_HEADER } = await import("../src/csrf.js");
const { env } = await import("../src/env.js");
const { createPmExtensionsRouter } = await import("../src/routes/pmExtensions.js");
database.createUser({ id: "owner", username: "owner", passwordHash: auth.hashPassword("test-password"), role: "member" });
database.createUser({ id: "other", username: "other", passwordHash: auth.hashPassword("test-password"), role: "member" });
database.insertProject("owner", "project-a", "A");
database.insertProject("owner", "project-b", "B");
database.insertProject("other", "project-c", "C");
const manifest = JSON.parse(fs.readFileSync(
  new URL("../../examples/plugins/project-evidence/plugin.json", import.meta.url), "utf8",
));
fs.mkdirSync(path.join(root, "plugins", manifest.id), { recursive: true });
fs.writeFileSync(path.join(root, "plugins", manifest.id, "plugin.json"), JSON.stringify(manifest));

test("HTTP grants enforce auth, CSRF, ownership, digest binding and retained uninstall history", async () => {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res, next) => {
    const cookies: Record<string, string> = {};
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const split = part.indexOf("=");
      if (split > 0) cookies[part.slice(0, split).trim()] = part.slice(split + 1).trim();
    }
    (req as Request & { cookies: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use(csrfProtection);
  app.use("/api/projects/:id/pm", createPmExtensionsRouter({ dataDir: root }));
  const { server, url } = await listenOnEphemeralPort(() => createServer(app));
  const token = auth.createSessionToken("owner");
  const csrf = createCsrfToken();
  const headers = { Cookie: `ch_session=${token}; ${CSRF_COOKIE}=${csrf}`,
    [CSRF_HEADER]: csrf, Origin: url, "Content-Type": "application/json" };
  const endpoint = `${url}/api/projects/project-a/pm/extensions`;
  const oldSecurity = env.securityMode;
  try {
    assert.equal((await fetch(endpoint)).status, 401);
    assert.equal((await fetch(`${url}/api/projects/project-c/pm/extensions`, { headers })).status, 404);
    const read = await fetch(endpoint, { headers });
    assert.equal(read.headers.get("cache-control"), "no-store");
    const data = await read.json() as { manifests: { digest: string }[] };
    const body = { pluginId: manifest.id, permissions: manifest.permissions,
      manifestDigest: data.manifests[0]!.digest, operationId: "http-grant-one" };
    env.securityMode = "remote-secure";
    assert.equal((await fetch(`${endpoint}/grants`, { method: "POST",
      headers: { Cookie: `ch_session=${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body) })).status, 403);
    const created = await fetch(`${endpoint}/grants`, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(created.status, 201);
    const grant = (await created.json() as { grant: { grantId: string } }).grant;
    assert.equal((await fetch(`${url}/api/projects/project-b/pm/extensions/grants/${grant.grantId}/revoke`,
      { method: "POST", headers, body: JSON.stringify({ expectedRevision: 1, operationId: "http-wrong-project" }) })).status, 404);
    fs.unlinkSync(path.join(root, "plugins", manifest.id, "plugin.json"));
    const retained = await fetch(endpoint, { headers });
    const current = await retained.json() as { plugins: unknown[]; grants: unknown[] };
    assert.equal(current.plugins.length, 0);
    assert.equal(current.grants.length, 1);
    assert.equal((await fetch(`${endpoint}/grants/${grant.grantId}/revoke`, {
      method: "POST", headers,
      body: JSON.stringify({ expectedRevision: 1, operationId: "http-revoke-one" }),
    })).status, 200);
    const manifestFile = path.join(root, "plugins", manifest.id, "plugin.json");
    fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, unexpectedScript: "bad" }));
    const invalid = await fetch(endpoint, { headers });
    assert.equal((await invalid.json() as { plugins: unknown[] }).plugins.length, 0);
    const legacy = { schemaVersion: "sovrel-plugin-v2", id: manifest.id, version: "1.0.0",
      displayName: "Legacy", description: "", entrySlot: "extensions",
      capabilities: ["readonly-panel"], panelSummary: "Legacy" };
    fs.writeFileSync(manifestFile, JSON.stringify(legacy));
    const legacyData = await (await fetch(endpoint, { headers })).json() as {
      manifests: { digest: string }[];
    };
    const legacyGrant = await fetch(`${endpoint}/grants`, { method: "POST", headers,
      body: JSON.stringify({ ...body, operationId: "http-legacy-grant",
        manifestDigest: legacyData.manifests[0]!.digest }) });
    assert.equal(legacyGrant.status, 409);
    assert.equal((await legacyGrant.json() as { code: string }).code, "incompatible");
    assert.equal(JSON.stringify(current).includes(root), false);
  } finally {
    env.securityMode = oldSecurity;
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
