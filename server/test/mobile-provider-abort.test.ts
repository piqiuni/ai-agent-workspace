import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";

import { readClaudeTranscript } from "../src/claude.js";
import { readLocalAgySessionTranscript } from "../src/sessions/localAgySessions.js";
import { readRemoteAgySessionTranscript } from "../src/sessions/remoteAgySessions.js";
import { readSession } from "../src/sessions/read.js";
import type { HostConfig } from "../src/db.js";
import type { HostConnection } from "../src/rpc/host-connection.js";

async function waitForSignal(seen: () => AbortSignal | undefined): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    if (seen()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("provider reader did not receive AbortSignal");
}

test("Codex readSession propagates AbortSignal into outstanding host requests", async () => {
  const abort = new AbortController();
  let seen: AbortSignal | undefined;
  const connection = {
    host: {
      id: "host-abort",
      config: { name: "Local", kind: "local", codexHome: os.tmpdir() },
    },
    request(
      _method: string,
      _params: unknown,
      _timeoutMs?: number,
      signal?: AbortSignal,
    ): Promise<never> {
      seen = signal;
      return new Promise<never>((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => reject(signal.reason ?? new Error("aborted")),
          { once: true },
        );
      });
    },
  } as unknown as HostConnection;
  const pending = readSession(connection, "host-abort", "thread-1", {
    turns: 10,
    fresh: true,
    signal: abort.signal,
  });
  await waitForSignal(() => seen);
  assert.equal(seen, abort.signal);
  abort.abort(new Error("cancelled"));
  await assert.rejects(pending, /cancelled|abort/);
});

test("Claude remote transcript reader forwards AbortSignal and stops on cancellation", async () => {
  const abort = new AbortController();
  let seen: AbortSignal | undefined;
  const config: HostConfig = {
    name: "SSH abort fixture",
    kind: "ssh",
    sshTarget: "fixture.invalid",
  };
  const pending = readClaudeTranscript(config, "claude-native-1", {
    turns: 10,
    signal: abort.signal,
    runRemoteAsync: (async (
      _config: HostConfig,
      _command: string[],
      _timeoutMs?: number,
      _connectTimeoutSeconds?: number,
      signal?: AbortSignal,
    ) => {
      seen = signal;
      return await new Promise((resolve) => {
        signal?.addEventListener(
          "abort",
          () => resolve({
            ok: false,
            stdout: "",
            stderr: "cancelled",
            code: null,
            timedOut: true,
          }),
          { once: true },
        );
      });
    }) as never,
  });
  await waitForSignal(() => seen);
  assert.equal(seen, abort.signal);
  abort.abort(new Error("cancelled"));
  await assert.rejects(pending, /cancelled|abort/);
});

test("remote AGY transcript reader forwards AbortSignal to its command runner", async () => {
  const abort = new AbortController();
  let seen: AbortSignal | undefined;
  const config: HostConfig = {
    name: "SSH AGY abort fixture",
    kind: "ssh",
    sshTarget: "fixture.invalid",
  };
  const pending = readRemoteAgySessionTranscript(config, "agynative1", {
    turns: 10,
    signal: abort.signal,
    runRemoteAsync: (async (
      _config: HostConfig,
      _command: string[],
      _timeoutMs?: number,
      _connectTimeoutSeconds?: number,
      signal?: AbortSignal,
    ) => {
      seen = signal;
      return await new Promise((resolve) => {
        signal?.addEventListener(
          "abort",
          () => resolve({
            ok: false,
            stdout: "",
            stderr: "cancelled",
            code: null,
            timedOut: true,
          }),
          { once: true },
        );
      });
    }) as never,
  });
  await waitForSignal(() => seen);
  assert.equal(seen, abort.signal);
  abort.abort(new Error("cancelled"));
  await assert.rejects(pending, /cancelled|abort/);
});

test("local AGY transcript reader rejects an already-aborted signal before file I/O", () => {
  const abort = new AbortController();
  abort.abort(new Error("cancelled"));
  assert.throws(
    () => readLocalAgySessionTranscript("agy:not-read", { signal: abort.signal }),
    /cancelled/,
  );
});
