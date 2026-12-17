import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request, type Response } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-cli-profiles-"));
const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-codex-home-"));
const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-claude-home-"));
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = crypto.randomBytes(32).toString("hex");

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const csrf = await import("../src/csrf.js");
const env = await import("../src/env.js");
const { ensureProfilesSchema } = await import("../src/db/profiles.js");
const { profilesRouter } = await import("../src/routes/profiles.js");
const { cliNativeConfigsRouter } = await import("../src/routes/cliNativeConfigs.js");
const { authRouter } = await import("../src/routes/auth.js");
const { editJsoncScalars, editTomlScalars } = await import("../src/cliNativeConfigs/editors.js");
const { createProfile } = await import("../src/profileStore.js");

env.env.host = "127.0.0.1";
env.env.remoteSecurityMode = "loopback-dev";
ensureProfilesSchema(db.db);

function createUser(label: string): db.User {
  return db.createUser({
    id: crypto.randomUUID(),
    username: `${label}-${crypto.randomBytes(4).toString("hex")}`,
    passwordHash: "unused-password-hash",
    role: "member",
  });
}

function cookie(user: db.User): string {
  return `ch_session=${auth.createSessionToken(user.id)}`;
}

const app = express();
app.use(express.json());
app.use((req: Request, _res, next) => {
  const header = req.headers.cookie;
  const cookies: Record<string, string> = {};
  if (header) {
    for (const part of header.split(";")) {
      const separator = part.indexOf("=");
      if (separator < 0) continue;
      cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
    }
  }
  (req as Request & { cookies: Record<string, string> }).cookies = cookies;
  next();
});
app.use(csrf.csrfProtection);
app.use("/api/auth", authRouter);
app.use("/api/profiles", profilesRouter);
app.use("/api/hosts", cliNativeConfigsRouter);
app.use((_error: unknown, _req: Request, res: Response) => {
  res.status(500).json({ error: "internal error", code: "internal_error" });
});

const server = createServer(app);
const { url: base } = await listenOnEphemeralPort(() => server);

async function call(
  pathname: string,
  init: { method?: string; body?: unknown; cookie?: string } = {},
) {
  const headers: Record<string, string> = {};
  if (init.cookie) headers.cookie = init.cookie;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${base}${pathname}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: response.status, body };
}

test("restricted native config editors preserve comments, unknown fields, and line endings", () => {
  const toml = '# keep\r\nmodel = "old" # inline\r\ncustom = 1\r\n\r\n[tools]\r\nname = "tool"\r\n';
  const edited = editTomlScalars(
    toml,
    { model: "new", approval_policy: "never" },
    ["model", "approval_policy"],
  );
  assert.match(edited.text, /model = "new" # inline\r\n/);
  assert.match(edited.text, /custom = 1\r\n/);
  assert.match(edited.text, /\[tools\]\r\nname = "tool"/);
  assert.match(edited.text, /approval_policy = "never"\r\n/);
  assert.equal(edited.unknownFieldCount, 1);

  const jsonc =
    '{\n  // keep this comment\n  "model": "old",\n  "permissions": { "defaultMode": "default", "other": 1 },\n  "unknown": true\n}\n';
  const next = editJsoncScalars(
    jsonc,
    { model: "new", "permissions.defaultMode": "acceptEdits" },
    ["model", "permissions.defaultMode"],
  );
  assert.match(next.text, /\/\/ keep this comment/);
  assert.match(next.text, /"unknown": true/);
  assert.match(next.text, /"other": 1/);
  assert.match(next.text, /"model": "new"/);
  assert.match(next.text, /"defaultMode": "acceptEdits"/);
  assert.equal(next.unknownFieldCount, 1);
});

test("CLI native config preview/apply/backup/rollback and Runtime Profile apply", async (t) => {
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      db.db.close();
    } catch {
      /* already closed */
    }
    for (const directory of [dataDir, codexHome, claudeHome]) {
      try {
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
      } catch {
        /* Windows SQLite cleanup */
      }
    }
  });

  const user = createUser("cli-profiles");
  const session = cookie(user);
  const host = db.insertHost(user.id, `local-${crypto.randomBytes(3).toString("hex")}`, {
    name: "Local",
    kind: "local",
    providers: ["codex", "claude-code"],
    codexHome,
    claudeHome,
  });

  const originalToml = '# user comment\r\nmodel = "old-model"\r\ncustom_flag = true\r\n';
  fs.writeFileSync(path.join(codexHome, "config.toml"), originalToml, "utf8");

  const view = await call(`/api/hosts/${host.id}/cli-config/codex`, { cookie: session });
  assert.equal(view.status, 200);
  const viewBody = view.body as {
    available: boolean;
    fields: Record<string, string>;
    revision: { digest: string };
    pathLabel: string;
  };
  assert.equal(viewBody.available, true);
  assert.equal(viewBody.pathLabel, "~/.codex/config.toml");
  assert.equal(viewBody.fields.model, "old-model");

  const preview = await call(`/api/hosts/${host.id}/cli-config/codex/preview`, {
    method: "POST",
    cookie: session,
    body: { fields: { model: "new-model", approval_policy: "never" } },
  });
  assert.equal(preview.status, 200);
  const previewBody = preview.body as {
    revision: { digest: string };
    diff: Array<{ field: string; changed: boolean }>;
    nextDigest: string;
  };
  assert.ok(previewBody.diff.some((row) => row.field === "model" && row.changed));
  assert.match(previewBody.nextDigest, /^[0-9a-f]{64}$/);

  const applied = await call(`/api/hosts/${host.id}/cli-config/codex/apply`, {
    method: "POST",
    cookie: session,
    body: {
      fields: { model: "new-model", approval_policy: "never" },
      expectedDigest: previewBody.revision.digest,
      confirmed: true,
    },
  });
  assert.equal(applied.status, 200);
  const appliedBody = applied.body as {
    applied: boolean;
    backupId: string;
    revision: { digest: string };
  };
  assert.equal(appliedBody.applied, true);
  assert.ok(appliedBody.backupId.endsWith(".bak"));
  const written = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
  assert.match(written, /# user comment/);
  assert.match(written, /custom_flag = true/);
  assert.match(written, /model = "new-model"/);
  assert.match(written, /approval_policy = "never"/);

  const stale = await call(`/api/hosts/${host.id}/cli-config/codex/apply`, {
    method: "POST",
    cookie: session,
    body: {
      fields: { model: "stale-model" },
      expectedDigest: previewBody.revision.digest,
      confirmed: true,
    },
  });
  assert.equal(stale.status, 409);
  assert.equal((stale.body as { code: string }).code, "config_revision_conflict");

  const backups = await call(`/api/hosts/${host.id}/cli-config/codex/backups`, {
    cookie: session,
  });
  const backupRows = (backups.body as { backups: Array<{ backupId: string }> }).backups;
  assert.ok(backupRows.length > 0);
  const rollback = await call(`/api/hosts/${host.id}/cli-config/codex/rollback`, {
    method: "POST",
    cookie: session,
    body: { backupId: backupRows[0]!.backupId, confirmed: true },
  });
  assert.equal(rollback.status, 200);
  assert.equal(fs.readFileSync(path.join(codexHome, "config.toml"), "utf8"), originalToml);

  fs.writeFileSync(
    path.join(claudeHome, "settings.json"),
    '{\n  // preserve\n  "model": "claude-old",\n  "permissions": { "defaultMode": "default", "x": 1 }\n}\n',
    "utf8",
  );
  const claudePreview = await call(`/api/hosts/${host.id}/cli-config/claude-code/preview`, {
    method: "POST",
    cookie: session,
    body: { fields: { model: "claude-new", "permissions.defaultMode": "acceptEdits" } },
  });
  assert.equal(claudePreview.status, 200);
  const claudeApplied = await call(`/api/hosts/${host.id}/cli-config/claude-code/apply`, {
    method: "POST",
    cookie: session,
    body: {
      fields: { model: "claude-new", "permissions.defaultMode": "acceptEdits" },
      expectedDigest: (claudePreview.body as { revision: { digest: string } }).revision.digest,
      confirmed: true,
    },
  });
  assert.equal(claudeApplied.status, 200);
  const claudeText = fs.readFileSync(path.join(claudeHome, "settings.json"), "utf8");
  assert.match(claudeText, /\/\/ preserve/);
  assert.match(claudeText, /"x": 1/);
  assert.match(claudeText, /"defaultMode": "acceptEdits"/);

  const created = createProfile(user.id, {
    providerId: "codex",
    displayName: "Runtime Defaults",
    syncable: {
      defaultPermission: "workspace",
      defaultModel: undefined,
      reasoningEffort: "high",
    },
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  const targets = await call(`/api/profiles/${created.profile.id}/targets`, {
    cookie: session,
  });
  assert.equal(targets.status, 200);
  assert.equal((targets.body as { targets: unknown[] }).targets.length, 1);

  const runtime = await call(`/api/profiles/${created.profile.id}/apply`, {
    method: "POST",
    cookie: session,
    body: { hostId: host.id, confirmed: true },
  });
  assert.equal(runtime.status, 200);
  const runtimeBody = runtime.body as {
    binding: { lastApplyStatus: string };
    apply: { sessionInput: { permission: string; effort: string } };
  };
  assert.equal(runtimeBody.binding.lastApplyStatus, "applied");
  assert.equal(runtimeBody.apply.sessionInput.permission, "workspace");
  assert.equal(runtimeBody.apply.sessionInput.effort, "high");

  const native = await call(`/api/profiles/${created.profile.id}/apply-native`, {
    method: "POST",
    cookie: session,
    body: { hostId: host.id, confirmed: true },
  });
  assert.equal(native.status, 200);
  const nativeText = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
  assert.match(nativeText, /model_reasoning_effort = "high"/);
  assert.match(nativeText, /sandbox_mode = "workspace-write"/);
});
