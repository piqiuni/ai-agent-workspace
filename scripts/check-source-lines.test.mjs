import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_MAX_LINES,
  DEFAULT_ROOTS,
  countLines,
  formatReport,
  isMainModule,
  parseArgs,
  scanSourceLines,
} from "./check-source-lines.mjs";

const SCRIPT_PATH = fileURLToPath(new URL("./check-source-lines.mjs", import.meta.url));

function makeLines(count, eol = "\n", trailingNewline = true) {
  if (count === 0) return "";
  const body = Array.from({ length: count }, (_, idx) => `line ${idx + 1}`).join(eol);
  return trailingNewline ? `${body}${eol}` : body;
}

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "check-source-lines-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeText(rootDir, relativePath, content) {
  const fullPath = path.join(rootDir, ...relativePath.split("/"));
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, "utf8");
}

test("countLines handles empty, LF, CRLF, trailing newlines, and boundary counts consistently", () => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("\n"), 1);
  assert.equal(countLines("\r\n"), 1);
  assert.equal(countLines("single"), 1);
  assert.equal(countLines("single\n"), 1);
  assert.equal(countLines("single\r\n"), 1);
  assert.equal(countLines("a\nb"), 2);
  assert.equal(countLines("a\nb\n"), 2);
  assert.equal(countLines("a\r\nb\r\n"), 2);
  assert.equal(countLines("a\nb\r\nc"), 3);
  assert.equal(countLines("a\n\n"), 2);
  assert.equal(countLines("a\r\n\r\n"), 2);

  assert.equal(countLines(makeLines(800, "\n", true)), 800);
  assert.equal(countLines(makeLines(800, "\r\n", true)), 800);
  assert.equal(countLines(makeLines(800, "\n", false)), 800);
  assert.equal(countLines(makeLines(801, "\n", true)), 801);
  assert.equal(countLines(makeLines(801, "\r\n", true)), 801);
});

test("parseArgs parses defaults, flags, and rejects invalid input", () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.maxLines, DEFAULT_MAX_LINES);
  assert.deepEqual(defaults.roots, DEFAULT_ROOTS);
  assert.equal(defaults.json, false);

  const eqSyntax = parseArgs(["--max-lines=500", "--roots=alpha/src, beta/src ", "--json"]);
  assert.equal(eqSyntax.maxLines, 500);
  assert.deepEqual(eqSyntax.roots, ["alpha/src", "beta/src"]);
  assert.equal(eqSyntax.json, true);

  const spaceSyntax = parseArgs(["--max-lines", "42", "--roots", "pkg-a,pkg-b"]);
  assert.equal(spaceSyntax.maxLines, 42);
  assert.deepEqual(spaceSyntax.roots, ["pkg-a", "pkg-b"]);

  assert.throws(() => parseArgs(["--max-lines=0"]), /positive integer/);
  assert.throws(() => parseArgs(["--max-lines=-5"]), /positive integer/);
  assert.throws(() => parseArgs(["--max-lines=abc"]), /positive integer/);
  assert.throws(() => parseArgs(["--max-lines"]), /requires a value/);
  assert.throws(() => parseArgs(["--roots="]), /at least one non-empty directory/);
  assert.throws(() => parseArgs(["--roots"]), /requires a value/);
  assert.throws(() => parseArgs(["--unknown"]), /unknown argument/);
});

test("scanSourceLines enforces 800-line boundary across LF/CRLF and empty files", async () => {
  await withTempDir(async (dir) => {
    await writeText(dir, "server/src/empty.ts", "");
    await writeText(dir, "server/src/exact-lf.ts", makeLines(800, "\n", true));
    await writeText(dir, "web/src/exact-crlf.tsx", makeLines(800, "\r\n", true));
    await writeText(dir, "src-tauri/src/lib.rs", makeLines(120, "\n", false));

    const pass = scanSourceLines({ rootDir: dir });
    assert.equal(pass.ok, true);
    assert.equal(pass.scannedFiles, 4);
    assert.equal(pass.violations.length, 0);
    assert.deepEqual(pass.maxFile, { file: "server/src/exact-lf.ts", lines: 800 });

    await writeText(dir, "web/src/over-limit.css", makeLines(801, "\r\n", true));
    await writeText(dir, "server/src/bigger.mjs", makeLines(950, "\n", true));

    const fail = scanSourceLines({ rootDir: dir });
    assert.equal(fail.ok, false);
    assert.equal(fail.scannedFiles, 6);
    assert.deepEqual(fail.violations, [
      { file: "server/src/bigger.mjs", lines: 950 },
      { file: "web/src/over-limit.css", lines: 801 },
    ]);
    assert.deepEqual(fail.maxFile, { file: "server/src/bigger.mjs", lines: 950 });

    const report = formatReport(fail);
    assert.match(report, /FAIL: 2 file\(s\) exceed 800 lines/);
    assert.match(report, /950 lines\s+server\/src\/bigger\.mjs/);
    assert.match(report, /801 lines\s+web\/src\/over-limit\.css/);
  });
});

test("scanSourceLines filters extensions, ignores build directories, and supports custom roots/maxLines", async () => {
  await withTempDir(async (dir) => {
    await writeText(dir, "pkg-a/keep.ts", makeLines(10));
    await writeText(dir, "pkg-a/keep.tsx", makeLines(15));
    await writeText(dir, "pkg-a/keep.rs", makeLines(20));
    await writeText(dir, "pkg-a/keep.css", makeLines(25));
    await writeText(dir, "pkg-a/keep.js", makeLines(30));
    await writeText(dir, "pkg-a/keep.mjs", makeLines(35));

    // Ignored extensions
    await writeText(dir, "pkg-a/readme.md", makeLines(1200));
    await writeText(dir, "pkg-a/data.json", makeLines(1200));
    await writeText(dir, "pkg-a/notes.txt", makeLines(1200));

    // Ignored directories
    await writeText(dir, "pkg-a/node_modules/huge.ts", makeLines(1500));
    await writeText(dir, "pkg-a/dist/bundle.js", makeLines(1500));
    await writeText(dir, "pkg-a/target/gen.rs", makeLines(1500));
    await writeText(dir, "pkg-a/.git/hook.mjs", makeLines(1500));

    // Second root
    await writeText(dir, "pkg-b/nested/exceeds.ts", makeLines(40));

    const result = scanSourceLines({
      rootDir: dir,
      roots: ["pkg-a", "pkg-b", "pkg-b/nested", "missing-dir"],
      maxLines: 30,
    });

    assert.equal(result.ok, false);
    assert.equal(result.scannedFiles, 7);
    assert.deepEqual(result.violations, [
      { file: "pkg-b/nested/exceeds.ts", lines: 40 },
      { file: "pkg-a/keep.mjs", lines: 35 },
    ]);
  });
});

test("CLI exits 0 when compliant, 1 when over limit, 2 on invalid args, and supports --json", async () => {
  await withTempDir(async (dir) => {
    const rootA = path.join(dir, "src-a");
    const rootB = path.join(dir, "src-b");
    await writeText(dir, "src-a/ok.ts", makeLines(10));
    await writeText(dir, "src-b/border.css", makeLines(12));

    const rootsArg = `--roots=${rootA},${rootB}`;

    const passRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--max-lines=12", rootsArg],
      { encoding: "utf8" },
    );
    assert.equal(passRun.status, 0, passRun.stderr);
    assert.match(passRun.stdout, /\[check-source-lines\] OK: scanned 2 file\(s\)/);
    assert.match(passRun.stdout, /12 lines/);

    const passJsonRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--max-lines=12", rootsArg, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(passJsonRun.status, 0, passJsonRun.stderr);
    const passJson = JSON.parse(passJsonRun.stdout);
    assert.equal(passJson.ok, true);
    assert.equal(passJson.scannedFiles, 2);
    assert.equal(passJson.violations.length, 0);

    const failRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--max-lines=10", rootsArg],
      { encoding: "utf8" },
    );
    assert.equal(failRun.status, 1);
    assert.match(failRun.stderr, /\[check-source-lines\] FAIL: 1 file\(s\) exceed 10 lines/);
    assert.match(failRun.stderr, /12 lines/);

    const failJsonRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--max-lines=10", rootsArg, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(failJsonRun.status, 1);
    const failJson = JSON.parse(failJsonRun.stdout);
    assert.equal(failJson.ok, false);
    assert.equal(failJson.violations.length, 1);
    assert.equal(failJson.violations[0].lines, 12);

    const badArgRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--max-lines=not-a-number"],
      { encoding: "utf8" },
    );
    assert.equal(badArgRun.status, 2);
    assert.match(badArgRun.stderr, /positive integer/);
  });
});

test("isMainModule returns false when check-source-lines is imported by tests", () => {
  assert.equal(isMainModule(new URL("./check-source-lines.mjs", import.meta.url).href), false);
});
