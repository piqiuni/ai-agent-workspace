// Windows CI wrapper for `cargo test --lib`.
//
// The test executable links against TaskDialogIndirect, which only exists in
// comctl32 v6. Without an embedded v6 manifest the loader aborts with
// 0xc0000139 STATUS_ENTRYPOINT_NOT_FOUND before any test runs. tauri-build
// embeds that manifest for the app binary but not for the test target, so we
// build without running, inject the manifest into a copy, then execute it.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
const manifestPath = path.join(repoRoot, "scripts", "ci-rust-test-manifest.xml");
const cargoArgs = [
  "test",
  "--manifest-path",
  "src-tauri/Cargo.toml",
  "--lib",
  "--no-run",
  "--message-format=json",
];

function fail(message) {
  console.error(`ci-rust-tests: ${message}`);
  process.exit(1);
}

function findMt() {
  const kitsRoot = path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Windows Kits", "10", "bin");
  if (fs.existsSync(kitsRoot)) {
    const candidates = fs
      .readdirSync(kitsRoot)
      .filter((entry) => /^\d+\.\d+\.\d+\.\d+$/.test(entry))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((version) => path.join(kitsRoot, version, "x64", "mt.exe"))
      .filter((candidate) => fs.existsSync(candidate));
    if (candidates.length > 0) {
      return candidates[0];
    }
  }
  const where = spawnSync("where.exe", ["mt.exe"], { encoding: "utf8" });
  const first = where.stdout?.split(/\r?\n/).find((line) => line.trim().length > 0);
  return first ? first.trim() : null;
}

const build = spawnSync("cargo", cargoArgs, {
  cwd: repoRoot,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
if (build.error) {
  fail(`could not run cargo: ${build.error.message}`);
}
process.stderr.write(build.stderr ?? "");

let executable = null;
for (const line of (build.stdout ?? "").split(/\r?\n/)) {
  if (!line.startsWith("{")) continue;
  let artifact;
  try {
    artifact = JSON.parse(line);
  } catch {
    continue;
  }
  if (
    artifact.reason === "compiler-artifact" &&
    artifact.profile?.test === true &&
    artifact.target?.name === "ai_agent_workspace_lib" &&
    artifact.executable
  ) {
    executable = artifact.executable;
  }
}
if (build.status !== 0) {
  fail(`cargo test --no-run failed with exit code ${build.status}`);
}
if (!executable) {
  fail("could not locate the test executable in cargo output");
}

const mt = findMt();
if (!mt) {
  fail("mt.exe (Windows SDK) not found");
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-rust-tests-"));
const injected = path.join(workDir, path.basename(executable));
fs.copyFileSync(executable, injected);

const inject = spawnSync(mt, ["-nologo", "-manifest", manifestPath, `-outputresource:${injected};#1`], {
  cwd: repoRoot,
  encoding: "utf8",
});
if (inject.error || inject.status !== 0) {
  process.stderr.write(inject.stdout ?? "");
  process.stderr.write(inject.stderr ?? "");
  fail(`manifest injection failed with exit code ${inject.status}`);
}

console.log(`ci-rust-tests: running ${injected}`);
const run = spawnSync(injected, [], { cwd: repoRoot, encoding: "utf8" });
if (run.error) {
  fail(`could not run the test executable: ${run.error.message}`);
}
process.stdout.write(run.stdout ?? "");
process.stderr.write(run.stderr ?? "");
process.exit(run.status ?? 1);
