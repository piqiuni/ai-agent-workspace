import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { WebSocket } from "ws";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "aiaw-service-hostname-"));
const children = [];
let browser;
let fakeAgent;
const SERVICE_LABEL = "Hostname preview with a deliberately long label for layout";

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function start(entry, args, env) {
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
  });
  children.push(child);
  return child;
}

async function ready(url, child) {
  for (let attempt = 0; attempt < 120 && child.exitCode === null; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
    if (response?.ok) return;
    await delay(100);
  }
  throw new Error(`Fixture did not start: ${url}`);
}

function agentServiceRequest(spec) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port: Number(spec.port),
        method: String(spec.method ?? "GET"),
        path: encodeURI(String(spec.path ?? "/")),
        headers: spec.headers ?? {},
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const headers = [];
          for (let index = 0; index < response.rawHeaders.length; index += 2) {
            headers.push([response.rawHeaders[index], response.rawHeaders[index + 1]]);
          }
          resolve({
            status: response.statusCode,
            headers,
            body: Buffer.concat(chunks).toString("base64"),
          });
        });
      },
    );
    request.on("error", reject);
    if (spec.body) request.write(Buffer.from(String(spec.body), "base64"));
    request.end();
  });
}

async function connectFakeAgent(url, token) {
  const socket = new WebSocket(`${url}/api/agent/ws?token=${token}`);
  await once(socket, "open");
  const opened = {};
  socket.on("message", async (raw) => {
    const frame = JSON.parse(String(raw));
    if (frame.t === "service") {
      try {
        const result = await agentServiceRequest(frame.spec ?? {});
        socket.send(JSON.stringify({ t: "serviceResult", id: frame.id, result }));
      } catch (error) {
        socket.send(JSON.stringify({
          t: "serviceResult",
          id: frame.id,
          error: { message: error instanceof Error ? error.message : String(error) },
        }));
      }
      return;
    }
    if (frame.t !== "svcws") return;
    if (frame.op === "open") {
      const upstream = new WebSocket(
        `ws://127.0.0.1:${frame.port}${frame.path}`,
        frame.protocols ?? [],
      );
      opened[frame.id] = upstream;
      upstream.on("open", () => socket.send(JSON.stringify({ t: "svcws", id: frame.id, op: "open" })));
      upstream.on("message", (data, binary) =>
        socket.send(JSON.stringify({
          t: "svcws",
          id: frame.id,
          op: "message",
          data: Buffer.from(data).toString("base64"),
          binary: Boolean(binary),
        })),
      );
      upstream.on("close", (code, reason) => {
        delete opened[frame.id];
        socket.send(JSON.stringify({
          t: "svcws",
          id: frame.id,
          op: "close",
          code,
          reason: String(reason),
        }));
      });
      upstream.on("error", (error) =>
        socket.send(JSON.stringify({
          t: "svcws",
          id: frame.id,
          op: "close",
          code: 1011,
          reason: error.message,
        })),
      );
      return;
    }
    const upstream = opened[frame.id];
    if (!upstream) return;
    if (frame.op === "send") {
      const data = Buffer.from(String(frame.data ?? ""), "base64");
      upstream.send(frame.binary ? data : data.toString("utf8"));
      return;
    }
    if (frame.op === "close") upstream.close(Number(frame.code ?? 1000), String(frame.reason ?? ""));
  });
  socket.send(
    JSON.stringify({
      t: "hello",
      instanceId: "smoke-service-hostname-agent",
      hosts: [{ alias: "fixture", state: "online", label: "Hosted preview agent" }],
    }),
  );
  return socket;
}

async function openServices(page) {
  await page.getByRole("button", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.waitFor();
  await settings.getByRole("button", { name: "Open service" }).click();
}

async function verifyHostnamePreview(browser, url, storageState, hostId, vitePort, hubPort) {
  const context = await browser.newContext({ storageState, viewport: { width: 1440, height: 1000 } });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(url);
    await openServices(page);

    const dialog = page.getByRole("dialog", { name: "Web services" });
    await dialog.waitFor();
    await dialog.getByLabel("Service port").fill(String(vitePort));
    await dialog.getByLabel("Service label").fill(SERVICE_LABEL);
    await dialog.getByRole("button", { name: "Map" }).click();
    await dialog
      .locator(".service-row .service-label")
      .filter({ hasText: SERVICE_LABEL })
      .waitFor();

    const confirm = dialog.locator(".service-preview-confirm");
    await confirm.waitFor();
    await confirm.getByText("Hosted", { exact: true }).waitFor();
    await confirm
      .getByText("Uses a dedicated service subdomain; only host-scoped application cookies are forwarded.", {
        exact: false,
      })
      .waitFor();

    const listed = await context.request.get(`${url}/api/hosts/${hostId}/services`);
    assert.ok(listed.ok(), await listed.text());
    const service = (await listed.json()).services.find(
      (entry) => entry.label === SERVICE_LABEL,
    );
    assert.ok(service, "service mapping was not persisted");
    assert.ok(service.publicUrl, "hostname service did not expose a public URL");
    assert.equal(service.publicUrl, `http://${service.hostLabel}.localhost:${hubPort}/?token=${service.token}`);

    const redactedUrl = `http://${service.hostLabel}.localhost:${hubPort}/`;
    const displayed = await confirm.locator(".service-preview-url").textContent();
    assert.equal(displayed, redactedUrl);
    assert.doesNotMatch(displayed, /[?&]token=/);

    const vite = start(
      "node_modules/vite/bin/vite.js",
      [
        path.join(temp, "app"),
        "--host",
        "127.0.0.1",
        "--port",
        String(vitePort),
        "--strictPort",
      ],
      {},
    );
    await ready(`http://127.0.0.1:${vitePort}/`, vite);

    const popupPromise = context.waitForEvent("page");
    await confirm.getByRole("button", { name: "Open preview" }).click();
    await confirm.waitFor({ state: "detached" });
    const popup = await popupPromise;
    const websockets = [];
    popup.on("websocket", (socket) => websockets.push(socket.url()));
    popup.on("pageerror", (error) => errors.push(`preview: ${error.message}`));
    popup.on("console", (message) => {
      if (message.type() === "error") errors.push(`preview console: ${message.text()}`);
    });
    await popup.waitForLoadState("domcontentloaded");
    assert.match(popup.url(), /^http:\/\/[^.]+\.localhost:\d+\/\?token=/u);
    await popup.getByText("HMR marker v1", { exact: true }).waitFor();

    const cookies = await context.cookies(redactedUrl);
    const serviceCookie = cookies.find((cookie) => cookie.name === "ch_service");
    assert.ok(serviceCookie, "first hostname request did not mint ch_service");
    assert.equal(serviceCookie.value, service.token);
    assert.equal(serviceCookie.httpOnly, true);
    assert.equal(serviceCookie.sameSite, "Lax");
    assert.equal(cookies.some((cookie) => cookie.name === "ch_session"), false);

    await popup.goto(redactedUrl);
    await popup.getByText("HMR marker v1", { exact: true }).waitFor();
    assert.equal(popup.url(), redactedUrl);

    const echo = await popup.evaluate(async () => {
      const response = await fetch("/__echo?room=2&token=app-token");
      return { status: response.status, body: await response.json() };
    });
    assert.equal(echo.status, 200);
    assert.equal(echo.body.url, "/__echo?room=2&token=app-token");

    await delay(100);
    const hmr = websockets.filter((value) => {
      try {
        return new URL(value).hostname === `${service.hostLabel}.localhost`;
      } catch {
        return false;
      }
    });
    assert.ok(hmr.length > 0, `HMR did not use the hostname origin: ${JSON.stringify(websockets)}`);

    const source = path.join(temp, "app", "src", "main.js");
    const original = await readFile(source, "utf8");
    await writeFile(source, original.replace("HMR marker v1", "HMR marker v2"));
    await popup.getByText("HMR marker v2", { exact: true }).waitFor();

    assert.deepEqual(errors, []);
    console.log("Hostname service preview passed with HTTP, cookies, app query token and HMR.");
  } finally {
    await context.close();
  }
}

try {
  await cp(
    path.join(process.cwd(), "scripts", "fixtures", "vite-hmr"),
    path.join(temp, "app"),
    { recursive: true },
  );
  await mkdir(path.join(temp, "hub"), { recursive: true });

  const hubPort = await freePort();
  const vitePort = await freePort();
  const url = `http://127.0.0.1:${hubPort}`;
  const username = "service-hostname-smoke";
  const password = randomBytes(24).toString("hex");
  const hub = start("server/dist/index.js", [], {
    HOST: "127.0.0.1",
    PORT: String(hubPort),
    CODEX_HUB_DATA: path.join(temp, "hub"),
    CODEX_HUB_ADMIN_USER: username,
    CODEX_HUB_ADMIN_PASSWORD: password,
    CODEX_HUB_SECRET: randomBytes(32).toString("hex"),
    CODEX_HUB_SERVICE_DOMAIN: `localhost:${hubPort}`,
    CODEX_HUB_SERVICE_SCHEME: "http",
  });
  await ready(`${url}/api/health`, hub);

  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  const setup = await browser.newContext();
  const login = await setup.request.post(`${url}/api/auth/login`, {
    data: { username, password },
  });
  assert.ok(login.ok(), await login.text());
  const createdAgent = await setup.request.post(`${url}/api/agents`, {
    data: { name: "Hosted preview agent" },
  });
  assert.ok(createdAgent.ok(), await createdAgent.text());
  const agent = await createdAgent.json();
  fakeAgent = await connectFakeAgent(url, agent.token);
  await delay(100);
  const listedHosts = await setup.request.get(`${url}/api/hosts`);
  assert.ok(listedHosts.ok(), await listedHosts.text());
  const host = (await listedHosts.json()).hosts.find(
    (entry) => entry.kind === "agent" && entry.name === "Hosted preview agent",
  );
  assert.ok(host, "agent fixture did not register a Host");
  const storageState = await setup.storageState();

  await verifyHostnamePreview(browser, url, storageState, host.id, vitePort, hubPort);
} finally {
  await browser?.close();
  fakeAgent?.terminate();
  await Promise.all(children.map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }));
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^aiaw-service-hostname-/);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
