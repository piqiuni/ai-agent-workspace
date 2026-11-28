import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { execFileSync } from "node:child_process";

const repo = path.resolve(import.meta.dirname, "..", "..");

function compileOnce() {
  execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "server/tsconfig.json"], {
    cwd: repo,
    stdio: "ignore",
  });
}

type Semantics = {
  platform: "win32" | "posix" | "unknown";
  caseSensitivity: "sensitive" | "insensitive" | "unknown";
  homePath: string | null;
};

const posix: Semantics = { platform: "posix", caseSensitivity: "sensitive", homePath: "/home/dev" };
const win32: Semantics = { platform: "win32", caseSensitivity: "insensitive", homePath: "C:\\Users\\dev" };
const unknown: Semantics = { platform: "unknown", caseSensitivity: "unknown", homePath: null };

test("compiled host path resolver loads", () => {
  compileOnce();
  assert.ok(true);
});

test("posix workspace references resolve lexically", async () => {
  const { parseWorkspaceRef, resolveWorkspaceRef, normalizeHostAbsolutePath } = await import(
    "../dist/hostPath.js"
  );

  assert.deepEqual(parseWorkspaceRef("workspace:ws-1/src/main.ts"), {
    workspaceId: "ws-1",
    relative: "src/main.ts",
  });
  assert.equal(normalizeHostAbsolutePath("/home/dev/project/", posix), "/home/dev/project");
  assert.equal(
    resolveWorkspaceRef("workspace:ws-1/./src/./main.ts", {
      workspaceId: "ws-1",
      root: "/home/dev/project/",
      semantics: posix,
    }),
    "/home/dev/project/src/main.ts",
  );
  assert.equal(
    resolveWorkspaceRef("workspace:ws-1", {
      workspaceId: "ws-1",
      root: "/home/dev/project",
      semantics: posix,
    }),
    "/home/dev/project",
  );
  assert.equal(
    resolveWorkspaceRef("workspace:ws-1/", {
      workspaceId: "ws-1",
      root: "/",
      semantics: posix,
    }),
    "/",
  );
});

test("win32 drive and UNC roots normalize without trusting Gateway shape", async () => {
  const { normalizeHostAbsolutePath, resolveWorkspaceRef } = await import("../dist/hostPath.js");

  assert.equal(normalizeHostAbsolutePath("c:/Work/Repo/", win32), "C:\\Work\\Repo");
  assert.equal(normalizeHostAbsolutePath("C:\\", win32), "C:\\");
  assert.equal(normalizeHostAbsolutePath("\\\\srv\\share\\repo\\", win32), "\\\\srv\\share\\repo");
  assert.equal(
    resolveWorkspaceRef("workspace:ws-2/src\\Main.ts", {
      workspaceId: "ws-2",
      root: "c:\\Work\\Repo\\",
      semantics: win32,
    }),
    "C:\\Work\\Repo\\src\\Main.ts",
  );
  assert.equal(
    resolveWorkspaceRef("workspace:ws-3/a/b", {
      workspaceId: "ws-3",
      root: "//srv/share/repo",
      semantics: { platform: "win32", caseSensitivity: "sensitive", homePath: null },
    }),
    "\\\\srv\\share\\repo\\a\\b",
  );
});

test("unknown semantics reject absolute paths instead of guessing", async () => {
  const { normalizeHostAbsolutePath, resolveWorkspaceRef, HostPathError } = await import(
    "../dist/hostPath.js"
  );

  for (const value of ["/home/dev", "C:\\work", "\\\\srv\\share"]) {
    assert.throws(
      () => normalizeHostAbsolutePath(value, unknown),
      (error: unknown) => error instanceof HostPathError && error.code === "platform_unknown",
    );
  }
  assert.throws(
    () =>
      resolveWorkspaceRef("workspace:ws-1/a", {
        workspaceId: "ws-1",
        root: "/home/dev",
        semantics: unknown,
      }),
    (error: unknown) => (error as { code?: string }).code === "platform_unknown",
  );
});

test("bare paths, NUL bytes, absolute mixes and escapes are rejected", async () => {
  const { parseWorkspaceRef, resolveWorkspaceRef, HostPathError } = await import(
    "../dist/hostPath.js"
  );

  const code = (expected: string) => (error: unknown) =>
    error instanceof HostPathError && error.code === expected;

  assert.throws(() => parseWorkspaceRef("/home/dev/project"), code("invalid_path"));
  assert.throws(() => parseWorkspaceRef("workspace:ws-1/a\0b"), code("invalid_path"));
  assert.throws(() => parseWorkspaceRef("workspace:/absolute"), code("invalid_path"));

  const context = { workspaceId: "ws-1", root: "/home/dev/project", semantics: posix };
  assert.throws(
    () => resolveWorkspaceRef("workspace:ws-1//etc/passwd", context),
    code("invalid_path"),
  );
  assert.throws(
    () => resolveWorkspaceRef("workspace:ws-1/../secret", context),
    code("path_outside_scope"),
  );
  assert.throws(
    () => resolveWorkspaceRef("workspace:ws-1/a/../../secret", context),
    code("path_outside_scope"),
  );
  assert.throws(
    () => resolveWorkspaceRef("workspace:ws-1/src\\main.ts", context),
    code("invalid_path"),
  );
  assert.throws(
    () => resolveWorkspaceRef("workspace:ws-1/src/C:/temp", context),
    code("invalid_path"),
  );
  assert.throws(
    () => resolveWorkspaceRef("workspace:other/a", context),
    code("path_outside_scope"),
  );
});

test("wrong-platform roots and device paths are rejected", async () => {
  const { normalizeHostAbsolutePath, HostPathError } = await import("../dist/hostPath.js");

  const code = (expected: string) => (error: unknown) =>
    error instanceof HostPathError && error.code === expected;

  assert.throws(() => normalizeHostAbsolutePath("C:\\work", posix), code("invalid_path"));
  assert.throws(() => normalizeHostAbsolutePath("\\\\srv\\share", posix), code("invalid_path"));
  assert.throws(() => normalizeHostAbsolutePath("/home/dev", win32), code("invalid_path"));
  assert.throws(() => normalizeHostAbsolutePath("C:relative", win32), code("invalid_path"));
  assert.throws(() => normalizeHostAbsolutePath("\\\\?\\C:\\work", win32), code("platform_unsupported"));
  assert.throws(() => normalizeHostAbsolutePath("\\\\.\\COM1", win32), code("platform_unsupported"));
  assert.throws(() => normalizeHostAbsolutePath("/dev/sda", posix), code("platform_unsupported"));
  assert.throws(
    () => normalizeHostAbsolutePath("/home/dev", { ...posix, platform: "plan9" as never }),
    code("platform_unknown"),
  );
});

test("scope checks honour case sensitivity at the boundary", async () => {
  const { isHostPathWithinScope } = await import("../dist/hostPath.js");

  assert.equal(isHostPathWithinScope("C:\\Work\\Repo", "c:/work/repo/src", win32), true);
  assert.equal(isHostPathWithinScope("C:\\Work\\Repo", "C:\\Work\\Repo2", win32), false);
  assert.equal(isHostPathWithinScope("C:\\Work\\Repo", "C:\\Other\\Repo", win32), false);
  assert.equal(
    isHostPathWithinScope("C:\\Work\\Repo", "c:/work/repo/src", {
      platform: "win32",
      caseSensitivity: "sensitive",
      homePath: null,
    }),
    false,
  );
  assert.equal(
    isHostPathWithinScope("C:\\Work\\Repo", "c:/work/repo/src", {
      platform: "win32",
      caseSensitivity: "unknown",
      homePath: null,
    }),
    false,
  );
  assert.equal(isHostPathWithinScope("/home/dev/repo", "/home/dev/repo-other", posix), false);
  assert.equal(isHostPathWithinScope("/home/dev/repo", "/home/dev/repo/a", posix), true);
});

test("host semantics default to unknown and never inherit the Gateway OS", async () => {
  const { hostPathSemanticsFrom } = await import("../dist/hostPath.js");

  assert.deepEqual(hostPathSemanticsFrom({}), unknown);
  assert.deepEqual(hostPathSemanticsFrom({ platform: "posix" }), {
    platform: "posix",
    caseSensitivity: "unknown",
    homePath: null,
  });
  assert.deepEqual(
    hostPathSemanticsFrom({
      platform: "win32",
      caseSensitivity: "insensitive",
      homePath: "C:\\Users\\dev",
    }),
    { platform: "win32", caseSensitivity: "insensitive", homePath: "C:\\Users\\dev" },
  );
  assert.deepEqual(hostPathSemanticsFrom({ platform: "plan9" as never }), unknown);
});

test("~ expands only from a Host-reported home path", async () => {
  const { expandHostHomePath, HostPathError } = await import("../dist/hostPath.js");

  assert.equal(expandHostHomePath("/home/dev/project", posix), "/home/dev/project");
  assert.equal(expandHostHomePath("~", posix), "/home/dev");
  assert.equal(expandHostHomePath("~/project/src", posix), "/home/dev/project/src");
  assert.equal(
    expandHostHomePath("~\\Work\\Repo", win32),
    "C:\\Users\\dev\\Work\\Repo",
  );
  assert.throws(
    () => expandHostHomePath("~/project", unknown),
    (error: unknown) => error instanceof HostPathError && error.code === "platform_unknown",
  );
  assert.throws(
    () => expandHostHomePath("~/project", { ...posix, homePath: null }),
    (error: unknown) => error instanceof HostPathError && error.code === "invalid_path",
  );
});
