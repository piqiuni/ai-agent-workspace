import assert from "node:assert/strict";
import test from "node:test";
import type { HostConfig, HostRow } from "../src/db.js";
import {
  dedupeWorkspaceHits,
  normalizeWorkspaceHitPath,
  searchHostFilesByCwd,
} from "../src/hostFiles.js";
import {
  MAX_WORKSPACE_CONTEXT_CHARS,
  resolveBodyWorkspaceMentions,
  resolveHostAbsolutePath,
} from "../src/mentions/injectWorkspaceMentions.js";

const sshConfig = { name: "piqiuni", kind: "ssh", enabled: true, host: "10.100.70.248", user: "piqiuni" } as unknown as HostConfig;
const sshHost: HostRow = { id: "h-piqiuni", userId: "u", config: sshConfig, createdAt: 1, updatedAt: 1 } as HostRow;
const CWD = "C:\\Projects\\stm32";

test("normalizeWorkspaceHitPath converts backslashes and strips the root case-insensitively", () => {
  assert.equal(normalizeWorkspaceHitPath("src\\main.c"), "src/main.c");
  assert.equal(normalizeWorkspaceHitPath("C:\\Projects\\stm32\\src\\main.c", CWD), "src/main.c");
  assert.equal(normalizeWorkspaceHitPath("c:/projects/STM32/src/main.c", CWD), "src/main.c");
  assert.equal(normalizeWorkspaceHitPath("./src//lib/", undefined), "src/lib");
});

test("dedupeWorkspaceHits is case-insensitive on Windows only", () => {
  const hits = [
    { path: "Src/Main.c", root: CWD, name: "Main.c", kind: "file" as const },
    { path: "src/main.c", root: CWD, name: "main.c", kind: "file" as const },
  ];
  assert.equal(dedupeWorkspaceHits(hits, true).length, 1);
  assert.equal(dedupeWorkspaceHits(hits, false).length, 2);
});

test("searchHostFilesByCwd on win32 SSH returns relative '/' paths, deduped, case-insensitive match", async () => {
  const calls: string[][] = [];
  const runner = async (_c: HostConfig, command: string[]) => {
    calls.push(command);
    const stdout = JSON.stringify({
      files: [
        { path: "Core\\Src\\Main.c", root: CWD, name: "Main.c", kind: "file" },
        { path: "core/src/main.c", root: CWD, name: "main.c", kind: "file" },
        { path: "C:\\Projects\\stm32\\Core\\Inc", root: CWD, name: "Inc", kind: "dir" },
        { path: "..\\escape.c", root: CWD, name: "escape.c", kind: "file" },
      ],
    });
    return { ok: true, code: 0, stdout, stderr: "", timedOut: false } as never;
  };
  const hits = await searchHostFilesByCwd(sshConfig, CWD, "MAIN", 20, runner);
  assert.deepEqual(hits.map((h) => h.path), ["Core/Src/Main.c"]);
  assert.ok(calls.length >= 1);
  const script = calls.map((c) => c.join(" ")).join("\n");
  assert.ok(/powershell/i.test(script), "uses PowerShell for a drive-letter root");
});

test("resolveHostAbsolutePath keeps the host separator style", () => {
  assert.equal(resolveHostAbsolutePath(CWD, "src/main.c"), "C:\\Projects\\stm32\\src\\main.c");
  assert.equal(resolveHostAbsolutePath("C:/Projects/stm32/", "src"), "C:\\Projects\\stm32\\src");
  assert.equal(resolveHostAbsolutePath("/home/u/proj", "src/a.c"), "/home/u/proj/src/a.c");
});

test("win32 SSH mention injection: absolute Windows paths, dedupe, folders as listings, size cap", async () => {
  const big = "x".repeat(40_000);
  const runRemote = async () =>
    ({
      ok: true,
      code: 0,
      stdout: JSON.stringify({
        items: [
          { path: "src/main.c", kind: "file", content: big, truncated: true },
          { path: "src", kind: "dir", content: "main.c\nutil.c", truncated: false },
        ],
      }),
      stderr: "",
      timedOut: false,
    }) as never;
  const result = await resolveBodyWorkspaceMentions({
    host: sshHost,
    cwd: CWD,
    userText: "look at @src/main.c",
    body: {
      context: {
        workspaceMentions: [
          { path: "src/main.c", kind: "file" },
          { path: "SRC\\Main.c", kind: "file" },
          { path: "src", kind: "dir" },
        ],
      },
    },
    runRemote,
  });
  assert.ok(result);
  assert.equal(result.mentions.length, 2, "case/separator duplicates collapse");
  assert.ok(result.contextText.includes("C:\\Projects\\stm32\\src\\main.c"));
  assert.ok(result.contextText.includes("C:\\Projects\\stm32\\src\\"));
  assert.ok(result.contextText.includes("main.c\nutil.c"), "folder is a listing");
  assert.ok(result.contextText.length <= MAX_WORKSPACE_CONTEXT_CHARS + 600);
  assert.ok(!result.contextText.includes(big));
});
