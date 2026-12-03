import assert from "node:assert/strict";
import test from "node:test";

import type { HostConfig, HostRow } from "../src/db.js";
import { resolveGatewayCodexBinary } from "../src/codexTerminalPrereq.js";
import { env } from "../src/env.js";
import { providerCapabilityDescriptors } from "../src/providers.js";

function host(config: HostConfig): HostRow {
  return {
    id: "provider-input-host",
    userId: "provider-input-user",
    config,
    createdAt: 1,
    updatedAt: 1,
  };
}

function descriptor(config: HostConfig, provider: string) {
  return providerCapabilityDescriptors(host(config)).find(
    (entry) => entry.provider === provider,
  );
}

test("Codex exposes app-server send separately from native PTY slash/mention", () => {
  const local = descriptor({ name: "local fixture", kind: "local" }, "codex");
  assert.equal(local?.adapterMode, "native-structured");
  assert.equal(local?.capabilities.send, "supported");
  assert.equal(local?.capabilities.slash, "unsupported");
  assert.equal(local?.capabilities.mention, "unsupported");
  assert.deepEqual(local?.nativeInput, {
    slash: "native-pty",
    mention: "native-pty",
  });

  // A proxy SSH Host has an app-server but no Gateway TUI attached to it.
  const proxy = descriptor(
    {
      name: "proxy fixture",
      kind: "ssh",
      sshTarget: "fixture.invalid",
      codexSshTransport: "proxy",
    },
    "codex",
  );
  assert.equal(proxy?.capabilities.send, "supported");
  assert.deepEqual(proxy?.nativeInput, {
    slash: "unsupported",
    mention: "unsupported",
  });

  // Managed SSH can open the Gateway Codex TUI against the remote app-server.
  const managed = descriptor(
    {
      name: "managed fixture",
      kind: "ssh",
      sshTarget: "fixture.invalid",
      codexSshTransport: "managed-websocket",
      codexBin: "codex",
    },
    "codex",
  );
  const gatewayCodex = resolveGatewayCodexBinary(env.codexBin);
  assert.deepEqual(
    managed?.nativeInput,
    gatewayCodex
      ? { slash: "native-pty", mention: "native-pty" }
      : { slash: "unsupported", mention: "unsupported" },
  );
});

test("Claude PTY owns slash and mention while its structured send stays closed", () => {
  const claude = descriptor(
    {
      name: "claude fixture",
      kind: "ssh",
      sshTarget: "fixture.invalid",
      claudeBin: "/usr/local/bin/claude",
    },
    "claude-code",
  );
  assert.equal(claude?.adapterMode, "pty-opaque");
  assert.equal(claude?.capabilities.send, "unsupported");
  assert.equal(claude?.capabilities.terminal, "supported");
  assert.deepEqual(claude?.nativeInput, {
    slash: "native-pty",
    mention: "native-pty",
  });

  const noBinary = descriptor(
    {
      name: "claude without binary",
      kind: "ssh",
      sshTarget: "fixture.invalid",
    },
    "claude-code",
  );
  assert.equal(noBinary?.capabilities.terminal, "unsupported");
  assert.deepEqual(noBinary?.nativeInput, {
    slash: "unsupported",
    mention: "unsupported",
  });
});

test("AGY ACP and stream-json keep unknown native input unknown", () => {
  const acp = descriptor({ name: "acp fixture", kind: "local" }, "agy");
  assert.equal(acp?.adapterMode, "acp");
  assert.equal(acp?.capabilities.send, "supported");
  assert.equal(acp?.capabilities.slash, "supported");
  assert.equal(acp?.capabilities.mention, "unsupported");
  assert.deepEqual(acp?.nativeInput, {
    slash: "native-transcript",
    mention: "unsupported",
  });

  const streamJson = descriptor(
    { name: "agent fixture", kind: "agent", agentId: "agent-a" },
    "agy",
  );
  assert.equal(streamJson?.adapterMode, "native-structured");
  assert.equal(streamJson?.capabilities.slash, "unknown");
  assert.equal(streamJson?.capabilities.mention, "unknown");
  assert.deepEqual(streamJson?.nativeInput, {
    slash: "unknown",
    mention: "unknown",
  });
});
