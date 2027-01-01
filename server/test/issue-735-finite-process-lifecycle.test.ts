import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";

import type { HostConfig } from "../src/db.js";
import { terminateProcessTreeAndWait } from "../src/providers/processTree.js";
import { runFiniteProcess } from "../src/rpc/finite-process.js";
import { runRemoteAsync } from "../src/rpc/host-remote-exec.js";
import {
  wrapRemoteDeadlineCommand,
  wrapRemoteShellCommand,
} from "../src/rpc/remotePathBootstrap.js";
import { remoteCommand, sshArgs } from "../src/rpc/ssh.js";

const localHost: HostConfig = {
  name: "Issue 735 local process fixture",
  kind: "local",
};

class FakeChild extends EventEmitter {
  pid = 41_735;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  readonly killSignals: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killSignals.push(signal);
    return true;
  }
}

function spawnReturning(child: FakeChild) {
  return (() => child as unknown as ChildProcess);
}

test("#735 process exit settles without waiting forever for a close event", async () => {
  const child = new FakeChild();
  const promise = runFiniteProcess(
    {
      command: "fixture",
      args: [],
      shell: false,
      windowsHide: true,
    },
    {
      timeoutMs: 1_000,
      runtime: {
        spawnFn: spawnReturning(child),
        terminateTree: () => assert.fail("a naturally exited process must not be killed"),
        postExitDrainMs: 20,
      },
    },
  );

  child.stdout.write("READY\n");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const started = Date.now();
  child.emit("exit", 0, null);
  const result = await promise;

  assert.ok(Date.now() - started < 250);
  assert.equal(result.ok, true);
  assert.equal(result.code, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.cleanup, "not_needed");
  assert.equal(result.stdout, "READY\n");
});

test("#735 a post-exit drain longer than the command deadline stays successful", async () => {
  const child = new FakeChild();
  const promise = runFiniteProcess(
    {
      command: "fixture",
      args: [],
      shell: false,
      windowsHide: true,
    },
    {
      timeoutMs: 30,
      runtime: {
        spawnFn: spawnReturning(child),
        postExitDrainMs: 100,
      },
    },
  );

  await new Promise<void>((resolve) => setTimeout(resolve, 15));
  child.emit("exit", 0, null);
  const result = await promise;

  assert.equal(result.ok, true);
  assert.equal(result.timedOut, false);
  assert.equal(result.code, 0);
  assert.equal(result.cleanup, "not_needed");
});

test("#735 timeout uses one authoritative deadline and terminates the tree once", async () => {
  const child = new FakeChild();
  let terminateCalls = 0;
  const promise = runFiniteProcess(
    {
      command: "fixture",
      args: [],
      shell: false,
      windowsHide: true,
    },
    {
      timeoutMs: 25,
      runtime: {
        spawnFn: spawnReturning(child),
        terminateTree: () => {
          terminateCalls += 1;
        },
        postExitDrainMs: 20,
      },
    },
  );

  child.stdout.write("DATA_IS_NOT_COMPLETION\n");
  const result = await promise;
  child.emit("exit", 0, null);
  child.emit("close", 0, null);
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.stdout, "DATA_IS_NOT_COMPLETION\n");
  assert.equal(result.cleanup, "confirmed");
  assert.equal(terminateCalls, 1);
});

test("#735 timeout waits for a bounded cleanup result before settling", async () => {
  const child = new FakeChild();
  let settled = false;
  let cleanupCalls = 0;
  const cleanup = Promise.withResolvers<boolean>();
  const promise = runFiniteProcess(
    {
      command: "fixture",
      args: [],
      shell: false,
      windowsHide: true,
    },
    {
      timeoutMs: 20,
      runtime: {
        spawnFn: spawnReturning(child),
        cleanupTimeoutMs: 200,
        terminateTree: () => {
          cleanupCalls += 1;
          return cleanup.promise;
        },
      },
    },
  ).then((result) => {
    settled = true;
    return result;
  });

  await new Promise<void>((resolve) => setTimeout(resolve, 30));
  child.emit("close", null, null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  cleanup.resolve(false);
  const result = await promise;
  assert.equal(cleanupCalls, 1);
  assert.equal(result.timedOut, true);
  assert.equal(result.cleanup, "unconfirmed");
});

test("#735 stdout overflow is bounded and terminates once", async () => {
  const child = new FakeChild();
  let terminateCalls = 0;
  const promise = runFiniteProcess(
    {
      command: "fixture",
      args: [],
      shell: false,
      windowsHide: true,
    },
    {
      timeoutMs: 1_000,
      limits: {
        stdoutLimitBytes: 5,
        failOnStdoutOverflow: true,
      },
      runtime: {
        spawnFn: spawnReturning(child),
        terminateTree: () => {
          terminateCalls += 1;
        },
      },
    },
  );

  child.stdout.write("abcdef");
  const result = await promise;

  assert.equal(result.stdout, "abcde");
  assert.equal(result.stdoutOverflow, true);
  assert.equal(terminateCalls, 1);
});

test("#735 stderr overflow stays bounded without changing a successful exit", async () => {
  const child = new FakeChild();
  const promise = runFiniteProcess(
    {
      command: "fixture",
      args: [],
      shell: false,
      windowsHide: true,
    },
    {
      timeoutMs: 1_000,
      limits: { stderrLimitBytes: 4 },
      runtime: {
        spawnFn: spawnReturning(child),
        postExitDrainMs: 10,
      },
    },
  );

  child.stderr.write("stderr-large");
  await new Promise<void>((resolve) => setImmediate(resolve));
  child.emit("exit", 0, null);
  const result = await promise;

  assert.equal(result.ok, true);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "stde");
  assert.equal(result.stderrOverflow, true);
});

test("#735 finite command matrix preserves exit, stdout, stderr, and bounded output", async () => {
  const cases: Array<{
    name: string;
    script: string;
    code: number;
    ok: boolean;
    stdout: string;
    stderr?: string;
  }> = [
    {
      name: "no output",
      script: "process.exit(0)",
      code: 0,
      ok: true,
      stdout: "",
      stderr: "",
    },
    {
      name: "stdout",
      script: 'process.stdout.write("stdout-value"); process.exit(0)',
      code: 0,
      ok: true,
      stdout: "stdout-value",
      stderr: "",
    },
    {
      name: "stderr",
      script: 'process.stderr.write("stderr-value"); process.exit(0)',
      code: 0,
      ok: true,
      stdout: "",
      stderr: "stderr-value",
    },
    {
      name: "nonzero exit",
      script: "process.exit(7)",
      code: 7,
      ok: false,
      stdout: "",
      stderr: "",
    },
    {
      name: "large stderr",
      script: 'process.stderr.write("e".repeat(512 * 1024)); process.exit(3)',
      code: 3,
      ok: false,
      stdout: "",
    },
  ];

  for (const entry of cases) {
    const result = await runRemoteAsync(
      localHost,
      [process.execPath, "-e", entry.script],
      5_000,
    );
    assert.equal(result.timedOut, false, entry.name);
    assert.equal(result.code, entry.code, entry.name);
    assert.equal(result.ok, entry.ok, entry.name);
    assert.equal(result.stdout, entry.stdout, entry.name);
    if (entry.stderr !== undefined) {
      assert.equal(result.stderr, entry.stderr, entry.name);
    }
    assert.ok(Buffer.byteLength(result.stderr) <= 64 * 1024, entry.name);
  }
});

test("#735 file-backed output captures stdout and applies byte bounds", async () => {
  const captured = await runFiniteProcess(
    {
      command: process.execPath,
      args: ["-e", "process.stdout.write('file-backed-output')"],
      shell: false,
      windowsHide: true,
    },
    {
      timeoutMs: 2_000,
      runtime: { outputMode: "files", postExitDrainMs: 0 },
    },
  );
  assert.equal(captured.ok, true);
  assert.equal(captured.stdout, "file-backed-output");

  const argv = 'space "quoted" and trailing\\';
  const quoted = await runFiniteProcess(
    {
      command: process.execPath,
      args: ["-e", "process.stdout.write(process.argv[1])", argv],
      shell: false,
      windowsHide: true,
    },
    {
      timeoutMs: 2_000,
      runtime: { outputMode: "files", postExitDrainMs: 0 },
    },
  );
  assert.equal(quoted.ok, true);
  assert.equal(quoted.stdout, argv);

  const bounded = await runFiniteProcess(
    {
      command: process.execPath,
      args: ["-e", "process.stdout.write('x'.repeat(128))"],
      shell: false,
      windowsHide: true,
    },
    {
      timeoutMs: 2_000,
      limits: { stdoutLimitBytes: 8 },
      runtime: { outputMode: "files", postExitDrainMs: 0 },
    },
  );
  assert.equal(bounded.stdout, "xxxxxxxx");
  assert.equal(bounded.stdoutOverflow, true);
});

test("#735 production cleanup waits until a live child tree is gone", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });

  assert.equal(
    await terminateProcessTreeAndWait(child, {
      sigkillDelayMs: 100,
      confirmTimeoutMs: 5_000,
    }),
    true,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(child.exitCode !== null || child.signalCode !== null);
});

test("#735 POSIX remote wrapper enforces the same finite deadline", () => {
  const wrapped = wrapRemoteDeadlineCommand(
    wrapRemoteShellCommand("'sh' '-c' 'printf %s'"),
    1_250,
  );
  assert.match(wrapped, /command -v timeout/);
  assert.match(wrapped, /exec timeout -s KILL 1\.250s sh -c /);
  assert.match(wrapped, /command -v setsid/);
  assert.match(wrapped, /exec 3<&0/);
  assert.match(wrapped, /<&3 & child=\$!/);
  assert.match(wrapped, /kill -KILL -- -\$\$/);
  assert.match(wrapped, /SOVREL_REMOTE_DEADLINE_UNAVAILABLE/);
  assert.ok(wrapped.includes("printf %s"));
});

test(
  "#735 setsid deadline fallback preserves stdin",
  { skip: process.platform === "win32" },
  (t) => {
    const setsid = ["/usr/bin/setsid", "/bin/setsid"].find((value) => fs.existsSync(value));
    const sleep = ["/usr/bin/sleep", "/bin/sleep"].find((value) => fs.existsSync(value));
    const cat = ["/usr/bin/cat", "/bin/cat"].find((value) => fs.existsSync(value));
    const sh = ["/usr/bin/sh", "/bin/sh"].find((value) => fs.existsSync(value));
    if (!setsid || !sleep || !cat || !sh) {
      t.skip("POSIX watchdog binaries are unavailable");
      return;
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-watchdog-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.symlinkSync(setsid, path.join(bin, "setsid"));
    fs.symlinkSync(sleep, path.join(bin, "sleep"));
    fs.symlinkSync(cat, path.join(bin, "cat"));
    fs.symlinkSync(sh, path.join(bin, "sh"));
    const output = path.join(root, "stdin.txt");
    const wrapped = wrapRemoteDeadlineCommand(`cat > '${output}'`, 2_000);
    const result = spawnSync(sh, ["-c", wrapped], {
      input: "stdin-preserved",
      encoding: "utf8",
      env: { PATH: bin },
      timeout: 5_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(output, "utf8"), "stdin-preserved");
  },
);

const windowsSshTarget =
  process.env.SOVREL_WINDOWS_SSH_ACCEPTANCE_TARGET?.trim() ?? "";
const windowsSshPort = Number(
  process.env.SOVREL_WINDOWS_SSH_ACCEPTANCE_PORT || "22",
);
const windowsSshBinaries = (
  process.env.SOVREL_WINDOWS_SSH_ACCEPTANCE_BINARIES ?? ""
)
  .split(";")
  .map((value) => value.trim())
  .filter(Boolean);

for (const binary of windowsSshBinaries) {
  const label = `${path.basename(path.dirname(binary))}/${path.basename(binary)}`;
  test(
    `#735 native Windows finite SSH matrix (${label})`,
    {
      skip:
        process.platform !== "win32"
        || !windowsSshTarget
        || !Number.isSafeInteger(windowsSshPort)
        || windowsSshPort <= 0,
      timeout: 30_000,
    },
    async () => {
      const config: HostConfig = {
        name: "Issue 735 native SSH acceptance",
        kind: "ssh",
        sshTarget: windowsSshTarget,
        sshPort: windowsSshPort,
      };
      const matrix = [
        { command: ["true"], code: 0, stdout: "", stderr: "" },
        {
          command: ["sh", "-c", "printf finite-stdout"],
          code: 0,
          stdout: "finite-stdout",
          stderr: "",
        },
        {
          command: ["sh", "-c", "printf finite-stderr >&2"],
          code: 0,
          stdout: "",
          stderr: "finite-stderr",
        },
        {
          command: ["sh", "-c", "exit 7"],
          code: 7,
          stdout: "",
          stderr: "",
        },
      ];
      const remoteFor = (
        command: string[],
        timeoutMs: number,
      ): string =>
        wrapRemoteDeadlineCommand(
          wrapRemoteShellCommand(remoteCommand(config, command)),
          timeoutMs,
        );

      for (const entry of matrix) {
        const result = await runFiniteProcess(
          {
            command: binary,
            args: [...sshArgs(config, 5), remoteFor(entry.command, 8_000)],
            shell: false,
            windowsHide: true,
          },
          { timeoutMs: 8_000 },
        );
        assert.equal(result.timedOut, false, entry.command.join(" "));
        assert.equal(result.code, entry.code, entry.command.join(" "));
        assert.equal(result.stdout, entry.stdout, entry.command.join(" "));
        assert.equal(result.stderr, entry.stderr, entry.command.join(" "));
      }

      const pidFile =
        `/tmp/sovrel-issue-735-${process.pid}-${Date.now()}-${label}.pid`;
      const timedOut = await runFiniteProcess(
        {
          command: binary,
          args: [
            ...sshArgs(config, 5),
            remoteFor(
              [
                "sh",
                "-c",
                `printf '%s' "$$" > ${pidFile}; exec sleep 30`,
              ],
              750,
            ),
          ],
          shell: false,
          windowsHide: true,
        },
        { timeoutMs: 750 },
      );
      assert.equal(timedOut.timedOut, true);
      await new Promise((resolve) => setTimeout(resolve, 1_000));

      const cleanup = await runFiniteProcess(
        {
          command: binary,
          args: [
            ...sshArgs(config, 5),
            remoteFor(
              [
                "sh",
                "-c",
                `p=$(cat ${pidFile} 2>/dev/null || true); ` +
                  `if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then ` +
                  `kill -9 "$p" 2>/dev/null || true; echo alive; ` +
                  `else echo gone; fi; rm -f ${pidFile}`,
              ],
              8_000,
            ),
          ],
          shell: false,
          windowsHide: true,
        },
        { timeoutMs: 8_000 },
      );
      assert.equal(cleanup.stdout.trim(), "gone");
    },
  );
}
