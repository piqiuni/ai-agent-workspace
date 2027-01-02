import assert from "node:assert/strict";
import test from "node:test";
import { WebSocketServer, type WebSocket } from "ws";

import {
  CODEX_APP_SERVER_COMPATIBILITY_CONTRACT,
  CodexAppServerCompatibilityError,
  assessCodexAppServerInitializeResult,
  boundedCodexAppServerInitTimeoutMs,
  codexAppServerCompatibilityFailure,
  negotiateCodexAppServer,
  type CodexAppServerInitializationTransport,
} from "../src/codexAppServerCompatibility.js";
import type { HostRow } from "../src/db.js";
import { classifyHostError } from "../src/probe.js";
import {
  HostConnection,
  type HostConnectionRuntime,
} from "../src/rpc/host-connection.js";

const now = 1_800_000_000_000;
const capabilities = ["experimentalApi", "requiredHumanApproval"];

test("app-server initialization deadlines are bounded", () => {
  assert.equal(boundedCodexAppServerInitTimeoutMs(undefined), 25_000);
  assert.equal(boundedCodexAppServerInitTimeoutMs(Number.NaN), 25_000);
  assert.equal(boundedCodexAppServerInitTimeoutMs(1), 50);
  assert.equal(boundedCodexAppServerInitTimeoutMs(999_999), 120_000);
});

function validResponse(version: string) {
  return {
    userAgent: `codex_hub/${version} (Windows 11; x86_64) dumb (codex_hub; 0.1.0)`,
    codexHome: "C:\\Users\\fixture\\.codex",
    platformFamily: "windows",
    platformOs: "windows",
  };
}

test("compatibility matrix accepts verified Codex versions", () => {
  const expected = [
    ["0.172.0", "verified_matrix"],
    ["0.180.0", "verified_matrix"],
  ] as const;
  for (const [version, support] of expected) {
    const assessed = assessCodexAppServerInitializeResult(
      validResponse(version),
      capabilities,
      { now },
    );
    assert.equal(assessed.ok, true);
    assert.equal(assessed.report.contract, CODEX_APP_SERVER_COMPATIBILITY_CONTRACT);
    assert.equal(assessed.report.status, "compatible");
    assert.equal(assessed.report.version, version);
    assert.equal(assessed.report.versionSource, "initialize");
    assert.equal(assessed.report.support, support);
    assert.equal(assessed.report.transportConnected, true);
    assert.equal(assessed.report.checkedAt, now);
    assert.equal(assessed.report.platformFamily, "windows");
    assert.deepEqual(assessed.report.declaredCapabilities, capabilities);
    assert.equal(JSON.stringify(assessed.report).includes("fixture"), false);
  }
});

test("an unverified future version reports contracts but remains blocked", () => {
  const assessed = assessCodexAppServerInitializeResult(
    validResponse("9.9.9"),
    capabilities,
    { now },
  );
  assert.equal(assessed.ok, false);
  assert.equal(assessed.report.status, "incompatible");
  assert.equal(assessed.report.support, "contract_only");
  assert.equal(assessed.report.errorCode, "capability_matrix_required");
  assert.equal(assessed.report.transportConnected, true);
  assert.match(assessed.report.nextAction ?? "", /verified Codex CLI|update Sovrel/i);
});

test("malformed initialize metadata fails closed without echoing paths or response values", () => {
  const cases: Array<{
    raw: unknown;
    code: string;
    version?: string;
  }> = [
    {
      raw: { ...validResponse("0.180.0"), codexHome: "relative/.codex" },
      code: "initialize_response_invalid",
    },
    {
      raw: { ...validResponse("0.180.0"), userAgent: "another-agent/0.180.0" },
      code: "provider_mismatch",
    },
    {
      raw: { ...validResponse("0.180.0"), userAgent: "codex-cli unknown" },
      code: "version_unrecognized",
    },
    {
      raw: { ...validResponse("0.180.0"), platformOs: "windows\nsecret" },
      code: "initialize_response_invalid",
    },
  ];
  for (const entry of cases) {
    const assessed = assessCodexAppServerInitializeResult(entry.raw, capabilities, { now });
    assert.equal(assessed.ok, false);
    assert.equal(assessed.report.status, "incompatible");
    assert.equal(assessed.report.errorCode, entry.code);
    assert.ok(assessed.report.nextAction);
    assert.equal(assessed.report.transportConnected, true);
    assert.equal(JSON.stringify(assessed.report).includes("relative/.codex"), false);
    assert.equal(JSON.stringify(assessed.report).includes("secret"), false);
  }
});

test("failure reports retain a redacted bounded diagnostic and a previous-version hint", () => {
  const error = new Error(
    "initialize timed out after 25000ms using Bearer supersecretvalue at C:\\Users\\alice\\private\\config.toml",
  );
  const report = codexAppServerCompatibilityFailure(error, capabilities, {
    now,
    versionHint: "0.180.0",
    versionSource: "previous_initialize",
  });
  assert.equal(report.status, "incompatible");
  assert.equal(report.errorCode, "initialize_timeout");
  assert.equal(report.version, "0.180.0");
  assert.equal(report.versionSource, "previous_initialize");
  assert.ok(report.nextAction);
  assert.equal(report.message?.includes("supersecretvalue"), false);
  assert.equal(report.message?.includes("alice"), false);
  assert.ok((report.message?.length ?? 0) < 600);
  assert.equal(
    classifyHostError(new CodexAppServerCompatibilityError(report), "offline"),
    "protocol-error",
  );
});

test("negotiation waits for the initialize response before sending initialized", async () => {
  const events: string[] = [];
  const transport: CodexAppServerInitializationTransport = {
    closed: false,
    async request(method, params) {
      events.push(`request:${method}`);
      assert.deepEqual(params, {
        clientInfo: { name: "codex_hub", title: "codex-hub", version: "0.1.0" },
        capabilities: {
          experimentalApi: true,
          requiredHumanApproval: true,
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      events.push("response:initialize");
      return validResponse("0.180.0");
    },
    notify(method) {
      events.push(`notify:${method}`);
    },
  };
  const outcome = await negotiateCodexAppServer({
    transport,
    capabilities: {
      experimentalApi: true,
      requiredHumanApproval: true,
    },
    timeoutMs: 100,
    timing: { now },
  });
  assert.deepEqual(events, [
    "request:initialize",
    "response:initialize",
    "notify:initialized",
  ]);
  assert.equal(outcome.report.status, "compatible");
  assert.equal(outcome.report.version, "0.180.0");
});

async function startStub(
  result: unknown | null,
): Promise<{
  url: string;
  methods: string[];
  close: () => Promise<void>;
}> {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const sockets = new Set<WebSocket>();
  const methods: string[] = [];
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("message", (raw) => {
      const frame = JSON.parse(String(raw)) as { id?: number; method?: string };
      if (typeof frame.method !== "string") return;
      methods.push(frame.method);
      if (frame.method === "initialize" && frame.id !== undefined && result !== null) {
        socket.send(JSON.stringify({ id: frame.id, result }));
      }
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("stub has no port");
  return {
    url: `ws://127.0.0.1:${address.port}`,
    methods,
    close: () => new Promise<void>((resolve, reject) => {
      for (const socket of sockets) socket.close();
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(predicate(), true, "condition did not settle before the deadline");
}

function wsHost(url: string): HostRow {
  return {
    id: "compat-host",
    userId: "compat-user",
    config: { name: "compat-host", kind: "ws", wsUrl: url },
    createdAt: 1,
    updatedAt: 1,
  };
}

test("HostConnection becomes online only after a compatible initialize response", async () => {
  const stub = await startStub(validResponse("0.180.0"));
  const connection = new HostConnection(wsHost(stub.url));
  try {
    await connection.ensureConnected();
    await waitFor(() => stub.methods.includes("initialized"));
    assert.deepEqual(stub.methods, ["initialize", "initialized"]);
    assert.equal(connection.state.status, "online");
    assert.equal(connection.state.errorKind, null);
    assert.equal(connection.state.serverVersion, validResponse("0.180.0").userAgent);
    assert.equal(connection.state.providerCompatibility?.status, "compatible");
    assert.equal(connection.state.providerCompatibility?.version, "0.180.0");
  } finally {
    await connection.closeAsync();
    await stub.close();
  }
});

test("HostConnection rejects an incompatible response and never sends initialized", async () => {
  const stub = await startStub({
    ...validResponse("0.180.0"),
    codexHome: "not-absolute",
  });
  const connection = new HostConnection(wsHost(stub.url));
  try {
    await assert.rejects(
      connection.ensureConnected(),
      (error: unknown) =>
        error instanceof CodexAppServerCompatibilityError
        && error.code === "initialize_response_invalid",
    );
    assert.deepEqual(stub.methods, ["initialize"]);
    assert.equal(connection.state.status, "offline");
    assert.equal(connection.state.errorKind, "protocol-error");
    assert.equal(typeof connection.state.lastErrorAt, "number");
    assert.equal(connection.state.serverVersion, null);
    assert.equal(connection.state.providerCompatibility?.status, "incompatible");
    assert.equal(connection.state.providerCompatibility?.transportConnected, true);
    assert.ok(connection.state.providerCompatibility?.nextAction);
    assert.equal(connection.connected, false);
  } finally {
    await connection.closeAsync();
    await stub.close();
  }
});

test("failed compatibility negotiation closes its transport exactly once", async () => {
  const stub = await startStub(null);
  const connection = new HostConnection(wsHost(stub.url), {
    initTimeoutMs: 25,
    now: Date.now,
  } as HostConnectionRuntime);
  try {
    await assert.rejects(
      connection.ensureConnected(),
      (error: unknown) =>
        error instanceof CodexAppServerCompatibilityError
        && error.code === "initialize_timeout",
    );
    assert.deepEqual(stub.methods, ["initialize"]);
    assert.equal(connection.connected, false);
    assert.equal(connection.state.providerCompatibility?.errorCode, "initialize_timeout");
    assert.equal(connection.state.providerCompatibility?.transportConnected, true);
    assert.ok(connection.state.providerCompatibility?.nextAction);
  } finally {
    await connection.closeAsync();
    await stub.close();
  }
});
