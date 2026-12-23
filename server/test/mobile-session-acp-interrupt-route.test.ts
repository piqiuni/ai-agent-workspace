import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import express, { type Request } from "express";

import { listenOnEphemeralPort } from "./ephemeral-port.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mobile-acp-route-"));
process.env.CODEX_HUB_DATA = dir;
process.env.CODEX_HUB_SECRET = "mobile-acp-route-secret";

const { db, createUser, insertHost } = await import("../src/db.js");
const { createSessionToken } = await import("../src/auth.js");
const { sessionInputRouter } = await import("../src/routes/sessions/input.js");
const {
  closeAllAcpSessions,
  createAcpSession,
} = await import("../src/providers/acp.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.resolve(here, "../../scripts/fixtures/acp/hardening-fixture.mjs");

test("HTTP interrupt propagates unconfirmed ACP delivery as outcome unknown", async (t) => {
  const userId = "acp-route-user";
  createUser({
    id: userId,
    username: "acp-route-user",
    passwordHash: "hash",
    role: "member",
  });
  const host = insertHost(userId, "host-acp-route", {
    name: "ACP route fixture",
    kind: "local",
    agyBin: process.execPath,
  });
  const state = await createAcpSession(userId, host, dir, {
    command: process.execPath,
    args: [fixture, "silent"],
  });
  state.status = "running";
  state.currentTurnId = "turn-live";
  state.adapter.close();

  const app = express();
  app.use(express.json());
  app.use((req: Request, _res, next) => {
    const cookies: Record<string, string> = {};
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const separator = part.indexOf("=");
      if (separator < 0) continue;
      cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
    }
    (req as Request & { cookies: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use("/api/hosts", sessionInputRouter);
  const { server, url } = await listenOnEphemeralPort(() => createServer(app));
  t.after(async () => {
    server.close();
    await once(server, "close").catch(() => undefined);
    closeAllAcpSessions();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const response = await fetch(
    `${url}/api/hosts/${host.id}/sessions/agy:${state.acpSessionId}/interrupt`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `ch_session=${createSessionToken(userId)}`,
      },
      body: "{}",
    },
  );
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(response.status, 502);
  assert.equal(body.code, "operation_outcome_unknown");
  assert.equal(state.status, "running");
  assert.equal(state.currentTurnId, "turn-live");
});
