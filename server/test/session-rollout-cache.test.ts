import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-rollout-cache-"));

interface FixtureSummary {
  id: string;
  title: string;
  cwd: string | null;
  nativeProjectId: string | null;
  projectId: string | null;
  source: string | null;
  updatedAt: number | null;
  createdAt: number | null;
  status: string;
  model: string | null;
  reasoningEffort: string | null;
  preview: string | null;
  liveOwner: unknown;
  ownership: string;
  rolloutPath: string | null;
}

function record(timestamp: string, payload: Record<string, unknown>): string {
  return JSON.stringify({
    timestamp,
    type: "event_msg",
    ordinal: Number(payload.ordinal ?? 1),
    payload,
  });
}

function message(
  turnId: string,
  id: string,
  role: "user" | "assistant",
  text: string,
  timestamp = "2026-11-25T00:00:01.000Z",
): string {
  return JSON.stringify({
    timestamp,
    type: "response_item",
    ordinal: 2,
    payload: {
      type: "message",
      turn_id: turnId,
      id,
      role,
      content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
    },
  });
}

function started(turnId: string, timestamp = "2026-11-25T00:00:00.000Z"): string {
  return record(timestamp, { type: "task_started", turn_id: turnId });
}

function summary(id: string, file: string): FixtureSummary {
  return {
    id,
    title: "Fixture",
    cwd: "/repo",
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: Date.now(),
    createdAt: Date.now() - 60_000,
    status: "idle",
    model: "fixture",
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: "unknown",
    rolloutPath: file,
  };
}

function connection(hostId: string): unknown {
  return {
    host: {
      id: hostId,
      config: { name: "fixture", kind: "local", codexHome: tempDir },
    },
    async request(): Promise<never> {
      throw new Error("fixture has no app-server");
    },
  };
}

function writeFixture(name: string, lines: string[]): string {
  const file = path.join(tempDir, `${name}.jsonl`);
  fs.writeFileSync(file, lines.map((line) => `${line}\n`).join(""));
  return file;
}

/** The ssh/ws branch runs `/bin/sh` on the Host; reuse a local shell as a probe. */
function remoteShell(): { argv: string[]; wsl: boolean } | null {
  if (process.platform === "win32") {
    const probe = spawnSync("wsl", ["-e", "bash", "-c", "exit 0"], { timeout: 20_000 });
    return probe.status === 0 ? { argv: ["wsl", "-e", "bash", "-c"], wsl: true } : null;
  }
  const probe = spawnSync("/bin/sh", ["-c", "exit 0"], { timeout: 10_000 });
  return probe.status === 0 ? { argv: ["/bin/sh", "-c"], wsl: false } : null;
}

function shellPath(file: string, wsl: boolean): string {
  if (!wsl) return file;
  return "/mnt/c" + file.slice(2).replaceAll("\\", "/");
}

test("unchanged readSession polls reuse the parsed rollout and never re-read it", async () => {
  const { readSession } = await import(distModule("sessions.js"));
  const { clearRolloutCache, rolloutCacheStats } = await import(
    distModule("rolloutCache.js")
  );
  clearRolloutCache();
  const file = writeFixture("stable", [started("turn-1"), message("turn-1", "item-1", "user", "hello")]);
  const host = connection("host-stable") as never;
  const before = rolloutCacheStats();
  let last: { turns: Array<{ items: Array<{ text: string }> }> } | null = null;
  for (let index = 0; index < 10; index += 1) {
    last = await readSession(host, "host-stable", "thread-stable", {
      turns: 20,
      fresh: true,
      session: summary("thread-stable", file) as never,
    });
  }
  const after = rolloutCacheStats();
  assert.equal(after.reads - before.reads, 1, "only the first poll reads the file");
  assert.equal(after.parses - before.parses, 1, "only the first poll parses it");
  assert.equal(last?.turns.at(-1)?.items[0]?.text, "hello");
});

test("an appended item becomes visible with one incremental parse", async () => {
  const { readSession } = await import(distModule("sessions.js"));
  const { clearRolloutCache, rolloutCacheStats } = await import(
    distModule("rolloutCache.js")
  );
  clearRolloutCache();
  const file = writeFixture("append", [started("turn-1"), message("turn-1", "item-1", "user", "hello")]);
  const host = connection("host-append") as never;
  const options = {
    turns: 20,
    fresh: true,
    session: summary("thread-append", file) as never,
  };
  await readSession(host, "host-append", "thread-append", options);
  const before = rolloutCacheStats();
  fs.appendFileSync(file, `${message("turn-1", "item-2", "assistant", "world")}\n`);
  const result = await readSession(host, "host-append", "thread-append", options);
  const after = rolloutCacheStats();
  assert.equal(after.parses - before.parses, 1, "one incremental parse");
  assert.equal(after.appendParses - before.appendParses, 1);
  assert.equal(after.fullParses - before.fullParses, 0, "no full reparse");
  assert.equal(
    result.turns.at(-1)?.items.some((item: { text: string | null }) => item.text === "world"),
    true,
  );
});

test("a same-size rewrite invalidates the cache instead of serving stale turns", async () => {
  const { readSession } = await import(distModule("sessions.js"));
  const { clearRolloutCache, rolloutCacheStats } = await import(
    distModule("rolloutCache.js")
  );
  clearRolloutCache();
  const first = [started("turn-1"), message("turn-1", "item-1", "user", "aaaaa")];
  const file = writeFixture("rewrite", first);
  const host = connection("host-rewrite") as never;
  const options = {
    turns: 20,
    fresh: true,
    session: summary("thread-rewrite", file) as never,
  };
  await readSession(host, "host-rewrite", "thread-rewrite", options);
  const before = rolloutCacheStats();
  const replacement = [started("turn-1"), message("turn-1", "item-1", "user", "bbbbb")];
  fs.writeFileSync(file, replacement.map((line) => `${line}\n`).join(""));
  const future = new Date(Date.now() + 2_000);
  fs.utimesSync(file, future, future);
  const result = await readSession(host, "host-rewrite", "thread-rewrite", options);
  const after = rolloutCacheStats();
  assert.equal(after.fullParses - before.fullParses, 1, "same size but new mtime reparses");
  assert.equal(result.turns.at(-1)?.items[0]?.text, "bbbbb");
});

test("a newly started turn appears after one incremental parse", async () => {
  const { readSession } = await import(distModule("sessions.js"));
  const { clearRolloutCache, rolloutCacheStats } = await import(
    distModule("rolloutCache.js")
  );
  clearRolloutCache();
  const file = writeFixture("next-turn", [
    started("turn-1"),
    message("turn-1", "item-1", "user", "first"),
  ]);
  const host = connection("host-next-turn") as never;
  const options = {
    turns: 20,
    fresh: true,
    session: summary("thread-next-turn", file) as never,
  };
  await readSession(host, "host-next-turn", "thread-next-turn", options);
  const before = rolloutCacheStats();
  fs.appendFileSync(
    file,
    `${started("turn-2", "2026-11-25T00:01:00.000Z")}\n` +
      `${message("turn-2", "item-2", "user", "second", "2026-11-25T00:01:01.000Z")}\n`,
  );
  const result = await readSession(host, "host-next-turn", "thread-next-turn", options);
  const after = rolloutCacheStats();
  assert.equal(after.appendParses - before.appendParses, 1);
  assert.deepEqual(result.turns.map((turn: { id: string }) => turn.id), ["turn-1", "turn-2"]);
  assert.equal(result.session.status, "running");
  assert.equal(result.turns.at(-1)?.items[0]?.text, "second");
});

test("deleting the rollout drops the entry instead of replaying the old transcript", async () => {
  const { readSession } = await import(distModule("sessions.js"));
  const { clearRolloutCache, rolloutCacheStats } = await import(
    distModule("rolloutCache.js")
  );
  clearRolloutCache();
  const file = writeFixture("delete", [started("turn-1"), message("turn-1", "item-1", "user", "gone soon")]);
  const host = connection("host-delete") as never;
  const options = {
    turns: 20,
    fresh: true,
    session: summary("thread-delete", file) as never,
  };
  await readSession(host, "host-delete", "thread-delete", options);
  fs.unlinkSync(file);
  const result = await readSession(host, "host-delete", "thread-delete", options);
  const stats = rolloutCacheStats();
  assert.equal(result.turns.length, 0);
  assert.equal(stats.byHost["host-delete"] ?? 0, 0);
});

test("replacing the rollout file parses the replacement, not the cached bytes", async () => {
  const { readSession } = await import(distModule("sessions.js"));
  const { clearRolloutCache, rolloutCacheStats } = await import(
    distModule("rolloutCache.js")
  );
  clearRolloutCache();
  const file = writeFixture("replace", [started("turn-1"), message("turn-1", "item-1", "user", "old")]);
  const host = connection("host-replace") as never;
  const options = {
    turns: 20,
    fresh: true,
    session: summary("thread-replace", file) as never,
  };
  await readSession(host, "host-replace", "thread-replace", options);
  const before = rolloutCacheStats();
  const next = writeFixture("replace-next", [
    started("turn-2"),
    message("turn-2", "item-9", "user", "new"),
  ]);
  fs.renameSync(next, file);
  const result = await readSession(host, "host-replace", "thread-replace", options);
  const after = rolloutCacheStats();
  assert.equal(after.fullParses - before.fullParses, 1);
  assert.deepEqual(result.turns.map((turn: { id: string }) => turn.id), ["turn-2"]);
  assert.equal(result.turns[0]?.items[0]?.text, "new");
});

test("truncating the rollout invalidates the cached offset", async () => {
  const { readSession } = await import(distModule("sessions.js"));
  const { clearRolloutCache, rolloutCacheStats } = await import(
    distModule("rolloutCache.js")
  );
  clearRolloutCache();
  const file = writeFixture("truncate", [
    started("turn-1"),
    message("turn-1", "item-1", "user", "will be truncated"),
  ]);
  const host = connection("host-truncate") as never;
  const options = {
    turns: 20,
    fresh: true,
    session: summary("thread-truncate", file) as never,
  };
  await readSession(host, "host-truncate", "thread-truncate", options);
  const before = rolloutCacheStats();
  fs.truncateSync(file, 7);
  const result = await readSession(host, "host-truncate", "thread-truncate", options);
  const after = rolloutCacheStats();
  assert.equal(after.fullParses - before.fullParses, 1, "a shorter file reparses");
  assert.equal(result.turns.length, 0, "the cached turn is not replayed after truncation");
});

test("two Hosts reading the same thread id keep separate rollout caches", async () => {
  const { readSession } = await import(distModule("sessions.js"));
  const { clearRolloutCache } = await import(distModule("rolloutCache.js"));
  clearRolloutCache();
  const first = writeFixture("host-a", [
    started("turn-a"),
    message("turn-a", "item-a", "user", "host a"),
  ]);
  const second = writeFixture("host-b", [
    started("turn-b"),
    message("turn-b", "item-b", "user", "host b"),
  ]);
  const options = { turns: 20, fresh: true };
  const a = await readSession(connection("host-a") as never, "host-a", "shared-thread", {
    ...options,
    session: summary("shared-thread", first) as never,
  });
  const b = await readSession(connection("host-b") as never, "host-b", "shared-thread", {
    ...options,
    session: summary("shared-thread", second) as never,
  });
  assert.equal(a.turns[0]?.items[0]?.text, "host a");
  assert.equal(b.turns[0]?.items[0]?.text, "host b");
});

test("the rollout cache is bounded per Host and in total", async () => {
  const { readSession } = await import(distModule("sessions.js"));
  const { clearRolloutCache, rolloutCacheStats, ROLLOUT_CACHE_LIMITS } = await import(
    distModule("rolloutCache.js")
  );
  clearRolloutCache();
  const host = connection("host-bounded") as never;
  for (let index = 0; index < ROLLOUT_CACHE_LIMITS.entriesPerHost + 4; index += 1) {
    const threadId = `thread-bounded-${index}`;
    const file = writeFixture(threadId, [
      started(`turn-${index}`),
      message(`turn-${index}`, `item-${index}`, "user", "bounded"),
    ]);
    await readSession(host, "host-bounded", threadId, {
      turns: 20,
      fresh: true,
      session: summary(threadId, file) as never,
    });
  }
  const stats = rolloutCacheStats();
  assert.ok(stats.entries <= ROLLOUT_CACHE_LIMITS.entries);
  assert.ok((stats.byHost["host-bounded"] ?? 0) <= ROLLOUT_CACHE_LIMITS.entriesPerHost);
});

test("the SSE snapshot path sees a stable version without re-reading the rollout", async () => {
  const { readSession } = await import(distModule("sessions.js"));
  const { clearRolloutCache, rolloutCacheStats } = await import(
    distModule("rolloutCache.js")
  );
  clearRolloutCache();
  const file = writeFixture("stream", [started("turn-1"), message("turn-1", "item-1", "user", "steady")]);
  const host = connection("host-stream") as never;
  const options = {
    turns: 8,
    live: true,
    fresh: true,
    session: summary("thread-stream", file) as never,
  };
  const before = rolloutCacheStats();
  const versions: string[] = [];
  for (let index = 0; index < 4; index += 1) {
    const result = await readSession(host, "host-stream", "thread-stream", options);
    versions.push(String(result.version ?? ""));
  }
  const after = rolloutCacheStats();
  assert.equal(after.reads - before.reads, 1);
  assert.equal(after.parses - before.parses, 1);
  assert.equal(new Set(versions).size, 1, "version is stable while the file is");
});

const shell = remoteShell();

test(
  "the remote shell branch stats first and reads only appended bytes",
  { skip: shell ? false : "no local shell for the remote-path fixture" },
  async () => {
    const { readSession } = await import(distModule("sessions.js"));
    const { clearRolloutCache, rolloutCacheStats } = await import(
      distModule("rolloutCache.js")
    );
    const { execFileSync } = await import("node:child_process");
    clearRolloutCache();
    const file = writeFixture("remote", [
      started("turn-1"),
      message("turn-1", "item-1", "user", "remote 中文"),
    ]);
    const remotePath = shellPath(file, shell!.wsl);
    const host = {
      host: { id: "host-remote", config: { name: "remote", kind: "ssh" } },
      async request(method: string, params: { command: string[] }): Promise<unknown> {
        assert.equal(method, "command/exec");
        const script = params.command[2]!;
        const stdout = execFileSync(shell!.argv[0]!, [...shell!.argv.slice(1), script], {
          encoding: "utf8",
        });
        return { stdout, exitCode: 0 };
      },
    } as never;
    const options = {
      turns: 20,
      fresh: true,
      session: summary("thread-remote", remotePath) as never,
    };
    const before = rolloutCacheStats();
    for (let index = 0; index < 3; index += 1) {
      await readSession(host, "host-remote", "thread-remote", options);
    }
    const unchanged = rolloutCacheStats();
    assert.equal(unchanged.reads - before.reads, 1, "one remote read for three polls");
    assert.equal(unchanged.parses - before.parses, 1);

    fs.appendFileSync(file, `${message("turn-1", "item-2", "assistant", "delta")}\n`);
    const result = await readSession(host, "host-remote", "thread-remote", options);
    const appended = rolloutCacheStats();
    assert.equal(appended.appendParses - unchanged.appendParses, 1);
    assert.equal(appended.reads - unchanged.reads, 1, "append reads only the delta");
    assert.equal(appended.bytesRead - unchanged.bytesRead, Buffer.byteLength(
      `${message("turn-1", "item-2", "assistant", "delta")}\n`,
      "utf8",
    ) + 64);
    assert.equal(result.turns.at(-1)?.items.at(-1)?.text, "delta");
  },
);
