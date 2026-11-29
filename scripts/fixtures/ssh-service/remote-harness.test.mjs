import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  cleanupRemoteFixture,
  createLocalRunner,
  createSshRunner,
  createWslRunner,
  installFixtureSource,
  assertRemoteBase,
  assertRemoteRunRoot,
  REMOTE_ROOT_RE,
  resolveRemoteRunRoot,
  startRemoteHmrFixture,
  stopRemoteHmrFixture,
  readRemoteFixtureState,
} from "./remote-harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureSource = path.join(here, "remote_hmr_fixture.py");
const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");

test("local fixture installs, starts, reads server.json, stops and cleans up", async () => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "aiaw-ssh-service-hmr-harness-")));
  const remoteRoot = path.join(base, "aiaw-ssh-service-hmr-0123456789abcdef");
  const runRoot = path.join(remoteRoot, "run");
  const runner = createLocalRunner();
  try {
    const fixturePath = await installFixtureSource({ runner, remoteRoot, sourcePath: fixtureSource });
    assert.ok((await stat(fixturePath)).isFile());

    const handle = await startRemoteHmrFixture({
      runner,
      fixturePath,
      runRoot,
      allowedBase: remoteRoot,
      python,
      safetySeconds: 120,
    });
    assert.equal(handle.state.status, "ready");
    assert.equal(handle.state.host, "127.0.0.1");
    const state = await readRemoteFixtureState({ runner, runRoot, expectStatus: "ready" });
    assert.equal(state.port, handle.state.port);

    const stop = await stopRemoteHmrFixture(handle);
    assert.equal(stop.stopped, true, JSON.stringify(stop));
    assert.equal(stop.state.stop_reason, "stdin");

    const cleanup = await cleanupRemoteFixture(handle, { verified: true, fixtureRoot: remoteRoot });
    assert.equal(cleanup.removed, true);
    assert.equal(cleanup.preserved, false);
    await assert.rejects(stat(remoteRoot));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("failed acceptance preserves the run root", async () => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "aiaw-ssh-service-hmr-harness-")));
  const remoteRoot = path.join(base, "aiaw-ssh-service-hmr-0123456789abcdef");
  const runRoot = path.join(remoteRoot, "run");
  const runner = createLocalRunner();
  try {
    const fixturePath = await installFixtureSource({ runner, remoteRoot, sourcePath: fixtureSource });
    const handle = await startRemoteHmrFixture({
      runner,
      fixturePath,
      runRoot,
      allowedBase: remoteRoot,
      python,
      safetySeconds: 120,
    });
    const cleanup = await cleanupRemoteFixture(handle, { verified: false });
    assert.equal(cleanup.preserved, true);
    assert.equal(cleanup.removed, false);
    assert.ok((await stat(handle.runRoot)).isDirectory());
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("POSIX base and run-root guards reject unsafe paths", () => {
  assert.equal(
    resolveRemoteRunRoot({
      runner: { posixPaths: true },
      baseDir: "/home/aiaw-test/.cache",
      runId: "0123456789abcdef",
    }),
    "/home/aiaw-test/.cache/aiaw-ssh-service-hmr-0123456789abcdef",
  );
  assert.throws(() => assertRemoteBase("/home/aiaw-test/.ssh"));
  assert.throws(() => assertRemoteBase("relative/base"));
  assert.throws(() => assertRemoteBase("/home/aiaw-test/../root"));
  assert.throws(() => assertRemoteRunRoot("/home/aiaw-test/.cache/aiaw-ssh-service-hmr-ABC"));
  assert.throws(() => assertRemoteRunRoot("/home/aiaw-test/../aiaw-ssh-service-hmr-0123456789abcdef"));
  const value = resolveRemoteRunRoot({
    runner: { posixPaths: true },
    baseDir: "/home/aiaw-test/.cache",
    runId: "0123456789abcdef",
  });
  assert.match(value, REMOTE_ROOT_RE);
});

test("SSH runner refuses default user state and builds isolated args", async () => {
  assert.throws(() => createSshRunner({ host: "user@host", user: "aiaw-test" }));
  assert.throws(() => createSshRunner({ host: "127.0.0.1", user: "root" }));
  assert.throws(() =>
    createSshRunner({
      host: "127.0.0.1",
      user: "aiaw-test",
      keyPath: path.join(process.env.HOME || process.env.USERPROFILE || "/", ".ssh", "id_ed25519"),
      knownHostsPath: "/tmp/known_hosts",
    }),
  );

  const base = await realpath(await mkdtemp(path.join(tmpdir(), "aiaw-ssh-service-hmr-key-")));
  try {
    const keyPath = path.join(base, "id_ed25519");
    const knownHostsPath = path.join(base, "known_hosts");
    await writeFile(keyPath, "test-key");
    await writeFile(knownHostsPath, "test-known-hosts");
    const runner = createSshRunner({
      host: "127.0.0.1",
      user: "aiaw-test",
      port: 2222,
      keyPath,
      knownHostsPath,
    });
    const argv = runner.argv(["python3", "/tmp/remote_hmr_fixture.py"]);
    assert.equal(argv[0], "ssh");
    assert.ok(argv.includes("BatchMode=yes"));
    assert.ok(argv.includes("StrictHostKeyChecking=yes"));
    assert.ok(argv.includes("IdentitiesOnly=yes"));
    assert.ok(argv.includes(`UserKnownHostsFile=${knownHostsPath}`));
    assert.ok(argv.includes("-i") && argv.includes(keyPath));
    assert.ok(argv.includes("--"));
    assert.ok(argv.includes("aiaw-test@127.0.0.1"));
    assert.deepEqual(argv.slice(-2), ["python3", "/tmp/remote_hmr_fixture.py"]);
    assert.ok(!argv.some((value) => String(value).includes(".codex")));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("WSL runner builds a direct argv without a default shell or user state", () => {
  const runner = createWslRunner({ distro: "Ubuntu-24.04", user: "aiaw-test" });
  assert.deepEqual(
    runner.argv(["python3", "/tmp/remote_hmr_fixture.py"]),
    [
      "wsl.exe",
      "-d", "Ubuntu-24.04",
      "-u", "aiaw-test",
      "--",
      "python3", "/tmp/remote_hmr_fixture.py",
    ],
  );
  assert.throws(() => createWslRunner({ distro: "Ubuntu 24.04" }));
  assert.throws(() => createWslRunner({ user: "root;bad" }));
});
