import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  assertVersionAgreement,
  cleanStaleTargetGatewayDirs,
  detectHostLibc,
  normalizeBundleVersion,
  shouldBundleProductionPackage,
  shouldSkipBundledFile,
} from "./prepare-tauri-gateway.mjs";

const repo = path.resolve(import.meta.dirname, "..");

function readJson(relative) {
  return JSON.parse(fs.readFileSync(path.join(repo, relative), "utf8"));
}

test("bundle version grammar matches the Gateway health grammar", async () => {
  const dist = path.join(repo, "server", "dist", "productVersion.js");
  if (!fs.existsSync(dist)) return;
  const server = await import(pathToFileURL(dist).href);
  const samples = [
    "0.1.12",
    " 1.0.0-beta.2 ",
    "",
    "   ",
    "0.1.12 extra",
    "0.1.12\n0.1.13",
    "x".repeat(65),
    42,
    null,
  ];
  for (const sample of samples) {
    assert.equal(
      normalizeBundleVersion(sample),
      server.normalizeProductVersion(sample),
      `grammar drifted for ${JSON.stringify(sample)}`,
    );
  }
});

test("version agreement normalizes whitespace and returns the shared version", () => {
  assert.equal(assertVersionAgreement(" 0.1.12 ", "0.1.12"), "0.1.12");
});

test("a one-sided version bump fails before bundling", () => {
  assert.throws(
    () => assertVersionAgreement("0.1.13", "0.1.12"),
    (error) => {
      assert.match(error.message, /version mismatch/);
      assert.match(error.message, /package\.json 0\.1\.13/);
      assert.match(error.message, /tauri\.conf\.json 0\.1\.12/);
      assert.match(error.message, /Bump both before building/);
      return true;
    },
  );
});

test("invalid versions are rejected with the offending source", () => {
  assert.throws(
    () => assertVersionAgreement("", "0.1.12"),
    /package\.json version is not a valid product version/,
  );
  assert.throws(
    () => assertVersionAgreement("0.1.12", "0.1.12 beta"),
    /tauri\.conf\.json version is not a valid product version/,
  );
});

test("the repository version sources currently agree", () => {
  const packageJson = readJson("package.json");
  const tauriConfig = readJson("src-tauri/tauri.conf.json");
  assert.equal(
    assertVersionAgreement(packageJson.version, tauriConfig.version),
    packageJson.version.trim(),
  );
});

test("detectHostLibc distinguishes glibc, musl, non-linux, and missing reports", () => {
  assert.equal(detectHostLibc("win32", { header: {} }), null);
  assert.equal(detectHostLibc("darwin", { header: { glibcVersionRuntime: "2.39" } }), null);
  assert.equal(detectHostLibc("linux", { header: { glibcVersionRuntime: "2.39" } }), "glibc");
  assert.equal(detectHostLibc("linux", { header: {} }), "musl");
  assert.equal(detectHostLibc("linux", null), null);
});

test("shouldBundleProductionPackage excludes foreign-libc native addons on Linux", () => {
  assert.equal(
    shouldBundleProductionPackage({ libc: ["musl"] }, { platform: "linux", libc: "glibc" }),
    false,
  );
  assert.equal(
    shouldBundleProductionPackage({ libc: ["glibc"] }, { platform: "linux", libc: "glibc" }),
    true,
  );
  assert.equal(
    shouldBundleProductionPackage({ libc: ["glibc"] }, { platform: "linux", libc: "musl" }),
    false,
  );
  assert.equal(
    shouldBundleProductionPackage({ libc: ["!musl"] }, { platform: "linux", libc: "musl" }),
    false,
  );
  assert.equal(
    shouldBundleProductionPackage({ libc: ["!musl"] }, { platform: "linux", libc: "glibc" }),
    true,
  );
  assert.equal(shouldBundleProductionPackage({}, { platform: "linux", libc: "glibc" }), true);
  assert.equal(
    shouldBundleProductionPackage({ libc: ["musl"] }, { platform: "win32", libc: null }),
    true,
  );
});

test("package-lock.json preserves libc metadata for Linux @node-datachannel prebuilds", () => {
  const lock = readJson("package-lock.json");
  assert.deepEqual(lock.packages["node_modules/@node-datachannel/linux-x64-gnu"].libc, ["glibc"]);
  assert.deepEqual(lock.packages["node_modules/@node-datachannel/linux-x64-musl"].libc, ["musl"]);
  assert.deepEqual(lock.packages["node_modules/@node-datachannel/linux-arm64-gnu"].libc, ["glibc"]);
  assert.deepEqual(lock.packages["node_modules/@node-datachannel/linux-arm64-musl"].libc, ["musl"]);
});

test("cleanStaleTargetGatewayDirs removes stale hashed assets under target gateway profiles", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-prep-clean-"));
  try {
    const staleRelease = path.join(temp, "src-tauri", "target", "release", "gateway", "web", "assets");
    const staleTriple = path.join(temp, "src-tauri", "target", "x86_64-pc-windows-msvc", "release", "gateway", "web", "assets");
    fs.mkdirSync(staleRelease, { recursive: true });
    fs.mkdirSync(staleTriple, { recursive: true });
    fs.writeFileSync(path.join(staleRelease, "ConsoleView-old.js"), "old");
    fs.writeFileSync(path.join(staleTriple, "ConsoleView-old2.js"), "old2");

    const removed = cleanStaleTargetGatewayDirs(temp, {});
    assert.equal(removed.length, 2);
    assert.equal(fs.existsSync(path.join(temp, "src-tauri", "target", "release", "gateway")), false);
    assert.equal(fs.existsSync(path.join(temp, "src-tauri", "target", "x86_64-pc-windows-msvc", "release", "gateway")), false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("shouldSkipBundledFile drops unused .pdb and .map files while keeping offline fonts and runtime binaries", () => {
  assert.equal(shouldSkipBundledFile("conpty.pdb"), true);
  assert.equal(shouldSkipBundledFile("PTY.PDB"), true);
  assert.equal(shouldSkipBundledFile("index.js.map"), true);
  assert.equal(shouldSkipBundledFile("app.css.MAP"), true);
  assert.equal(shouldSkipBundledFile("MiSans.1.woff2"), false);
  assert.equal(shouldSkipBundledFile("pty.node"), false);
  assert.equal(shouldSkipBundledFile("index.js"), false);
  assert.equal(shouldSkipBundledFile("windowsPinnedImageReader.cs"), false);
});
