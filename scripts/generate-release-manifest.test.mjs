import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  classifyArtifact,
  generateReleaseManifest,
  RELEASE_MANIFEST_SCHEMA_VERSION,
  sanitizeErrorMessage,
} from "./generate-release-manifest.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const GENERATOR_PATH = path.join(HERE, "generate-release-manifest.mjs");
const PWA_UPDATE_PATH = path.join(REPO_ROOT, "web", "src", "lib", "pwaUpdate.ts");
const RELEASE_WORKFLOW_PATH = path.join(REPO_ROOT, ".github", "workflows", "release.yml");
const FIXED_TIMESTAMP = "2026-12-04T12:00:00.000Z";

const sha256Of = (input) => createHash("sha256").update(input).digest("hex");
const makeTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function populateSampleArtifacts(rootDir, reverse = false) {
  const specs = [
    { rel: "windows-x86_64/Sovrel_0.2.0_x64_en-US.msi", content: "fake-msi-payload-0.2.0" },
    { rel: "windows-x86_64/Sovrel_0.2.0_x64-setup.exe", content: "fake-nsis-payload-0.2.0" },
    { rel: "macos-aarch64/Sovrel_0.2.0_aarch64.dmg", content: "fake-dmg-payload-0.2.0" },
    { rel: "macos-aarch64/Sovrel_0.2.0_aarch64.app.tar.gz", content: "fake-app-tarball-0.2.0" },
    { rel: "linux-x86_64/Sovrel_0.2.0_amd64.AppImage", content: "fake-appimage-payload-0.2.0" },
    { rel: "linux-x86_64/Sovrel_0.2.0_amd64.deb", content: "fake-deb-payload-0.2.0" },
    { rel: "windows-x86_64/build.log", content: "ignored log file" },
  ];
  for (const item of reverse ? [...specs].reverse() : specs) {
    const full = path.join(rootDir, item.rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, item.content, "utf8");
  }
  return specs.filter((item) => !item.rel.endsWith(".log"));
}

let cachedVerifyFn = null;
async function runVerifyReleaseManifest(currentVersion, manifest) {
  if (!cachedVerifyFn) {
    try {
      const mod = await import(pathToFileURL(PWA_UPDATE_PATH).href);
      cachedVerifyFn = (cur, doc) => mod.verifyReleaseManifest(cur, doc);
    } catch {
      cachedVerifyFn = (cur, doc) => {
        const script =
          `import { verifyReleaseManifest } from ${JSON.stringify(pathToFileURL(PWA_UPDATE_PATH).href)};\n` +
          `const p = JSON.parse(process.env.VERIFY_PAYLOAD);\n` +
          `process.stdout.write(JSON.stringify(verifyReleaseManifest(p.currentVersion, p.manifest)));`;
        const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: { ...process.env, VERIFY_PAYLOAD: JSON.stringify({ currentVersion: cur, manifest: doc }) },
        });
        assert.equal(run.status, 0, `tsx bridge failed: ${run.stderr}`);
        return JSON.parse(run.stdout);
      };
    }
  }
  return cachedVerifyFn(currentVersion, manifest);
}

test("generates deterministic SHA256SUMS.txt and release-manifest.json with exact hashes", async () => {
  const dirA = makeTempDir("rel-manifest-a-");
  const dirB = makeTempDir("rel-manifest-b-");
  const outA = path.join(dirA, "out");
  const outB = path.join(dirB, "out");

  try {
    const expectedSpecs = populateSampleArtifacts(path.join(dirA, "in"), false);
    populateSampleArtifacts(path.join(dirB, "in"), true);

    const common = { version: "0.2.0", channel: "stable", publishedAt: FIXED_TIMESTAMP, signed: false };
    const resA = await generateReleaseManifest({ ...common, inputDir: path.join(dirA, "in"), outputDir: outA });
    const resB = await generateReleaseManifest({ ...common, inputDir: path.join(dirB, "in"), outputDir: outB });

    assert.equal(resA.wroteFiles, true);
    assert.equal(resA.sha256SumsText, resB.sha256SumsText, "SHA256SUMS.txt must be deterministic");
    assert.equal(resA.manifestJsonText, resB.manifestJsonText, "manifest JSON must be deterministic");

    const diskManifest = JSON.parse(fs.readFileSync(path.join(outA, "release-manifest.json"), "utf8"));
    const diskSums = fs.readFileSync(path.join(outA, "SHA256SUMS.txt"), "utf8");

    assert.equal(diskManifest.schemaVersion, RELEASE_MANIFEST_SCHEMA_VERSION);
    assert.equal(diskManifest.version, "0.2.0");
    assert.equal(diskManifest.channel, "stable");
    assert.equal(diskManifest.publishedAt, FIXED_TIMESTAMP);
    assert.equal(diskManifest.signed, false);
    assert.equal(diskManifest.signatureStatus, "unsigned");
    assert.equal(diskManifest.sha256, sha256Of(diskSums));
    assert.equal(diskManifest.notesUrl, "https://github.com/piqiuni/ai-agent-workspace/releases/tag/v0.2.0");
    assert.equal(diskManifest.releaseNotesUrl, diskManifest.notesUrl);
    assert.equal(diskManifest.artifacts.length, expectedSpecs.length);

    for (const spec of expectedSpecs) {
      const fileName = path.basename(spec.rel);
      const expectedHash = sha256Of(spec.content);
      const entry = diskManifest.artifacts.find((item) => item.fileName === fileName);
      assert.ok(entry, `missing artifact ${fileName}`);
      assert.equal(entry.sha256, expectedHash);
      assert.equal(entry.sizeBytes, Buffer.byteLength(spec.content, "utf8"));
      assert.match(entry.sha256, /^[0-9a-f]{64}$/);
      assert.ok(diskSums.includes(`${expectedHash}  ${fileName}\n`), `SHA256SUMS missing ${fileName}`);
    }
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test("generated manifest passes web/src/lib/pwaUpdate.ts verifyReleaseManifest end-to-end", async () => {
  const dir = makeTempDir("rel-manifest-e2e-");
  try {
    populateSampleArtifacts(dir);
    const base = { inputDir: dir, version: "0.2.0", channel: "stable", publishedAt: FIXED_TIMESTAMP, dryRun: true };

    const unsignedRes = await generateReleaseManifest({ ...base, signed: false });
    const unsignedCheck = await runVerifyReleaseManifest("0.1.30", unsignedRes.manifest);
    assert.equal(unsignedCheck.valid, true);
    assert.equal(unsignedCheck.readOnly, true);
    assert.equal(unsignedCheck.autoInstallAllowed, false);
    assert.equal(unsignedCheck.status, "update_available");
    assert.equal(unsignedCheck.sha256Valid, true);
    assert.equal(unsignedCheck.signatureStatus, "unsigned");
    assert.deepEqual(unsignedCheck.errors, []);
    assert.ok(unsignedCheck.warnings.includes("release_not_signed"));

    const signedRes = await generateReleaseManifest({ ...base, signed: true });
    const signedCheck = await runVerifyReleaseManifest("0.2.0", signedRes.manifest);
    assert.equal(signedCheck.valid, true);
    assert.equal(signedCheck.status, "up_to_date");
    assert.equal(signedCheck.signatureStatus, "verified");
    assert.deepEqual(signedCheck.errors, []);
    assert.deepEqual(signedCheck.warnings, []);

    const partialRes = await generateReleaseManifest({ ...base, signedPlatforms: ["windows-x86_64"] });
    assert.equal(partialRes.manifest.signed, false);
    assert.equal(partialRes.manifest.signatureStatus, "unverified");
    assert.equal(partialRes.manifest.artifacts.filter((a) => a.os === "windows").every((a) => a.signed), true);
    assert.equal(partialRes.manifest.artifacts.filter((a) => a.os !== "windows").every((a) => !a.signed), true);
    const partialCheck = await runVerifyReleaseManifest("0.1.30", partialRes.manifest);
    assert.equal(partialCheck.valid, true);
    assert.equal(partialCheck.signatureStatus, "unverified");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("never leaks local absolute paths or environment secrets in output or CLI errors", async () => {
  const dir = makeTempDir("rel-manifest-leak-");
  const outDir = path.join(dir, "output");
  const secretSentinel = "SUPER_SECRET_RELEASE_TOKEN_XYZ987";
  try {
    populateSampleArtifacts(path.join(dir, "in"));
    const run = spawnSync(
      process.execPath,
      [
        GENERATOR_PATH, "--input-dir", path.join(dir, "in"), "--output-dir", outDir,
        "--version", "0.2.0", "--published-at", FIXED_TIMESTAMP, "--signed", "false",
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { ...process.env, WINDOWS_CERTIFICATE_PASSWORD: secretSentinel },
      },
    );
    assert.equal(run.status, 0, run.stderr);

    const combined =
      fs.readFileSync(path.join(outDir, "release-manifest.json"), "utf8") +
      fs.readFileSync(path.join(outDir, "SHA256SUMS.txt"), "utf8") +
      run.stdout;

    assert.equal(combined.includes(dir), false, "must not leak temp directory path");
    assert.equal(combined.includes(os.homedir()), false, "must not leak home directory");
    assert.equal(combined.includes(REPO_ROOT), false, "must not leak repo root path");
    assert.equal(combined.includes(secretSentinel), false, "must not leak env secrets");
    assert.equal(/[A-Za-z]:\\Users\\|\/home\/|\/Users\/|\/tmp\//.test(combined), false);
    assert.equal(
      sanitizeErrorMessage("failed at C:\\Users\\secret\\foo.msi and /home/runner/bar"),
      "failed at <redacted-path> and <redacted-path>",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects invalid semver, empty directories, insecure URLs, duplicates, and escaping symlinks", async () => {
  const dir = makeTempDir("rel-manifest-err-");
  const outside = makeTempDir("rel-manifest-outside-");
  try {
    const emptyDir = path.join(dir, "empty");
    fs.mkdirSync(emptyDir, { recursive: true });
    await assert.rejects(
      () => generateReleaseManifest({ inputDir: emptyDir, version: "0.2.0", dryRun: true }),
      /no supported release artifacts/i,
    );

    const validDir = path.join(dir, "valid");
    populateSampleArtifacts(validDir);
    for (const badVersion of ["", "v0.2.0", "not-semver", "1.2", "../0.2.0"]) {
      await assert.rejects(
        () => generateReleaseManifest({ inputDir: validDir, version: badVersion, dryRun: true }),
        /invalid --version/i,
      );
    }

    await assert.rejects(
      () => generateReleaseManifest({ inputDir: validDir, version: "0.2.0", notesUrl: "http://insecure.example/n", dryRun: true }),
      /invalid --notes-url/i,
    );
    await assert.rejects(
      () => generateReleaseManifest({ inputDir: validDir, version: "0.2.0", channel: "../bad", dryRun: true }),
      /invalid --channel/i,
    );

    const dupDir = path.join(dir, "dup");
    fs.mkdirSync(path.join(dupDir, "a"), { recursive: true });
    fs.mkdirSync(path.join(dupDir, "b"), { recursive: true });
    fs.writeFileSync(path.join(dupDir, "a", "Sovrel_0.2.0_x64.msi"), "one");
    fs.writeFileSync(path.join(dupDir, "b", "Sovrel_0.2.0_x64.msi"), "two");
    await assert.rejects(
      () => generateReleaseManifest({ inputDir: dupDir, version: "0.2.0", dryRun: true }),
      /duplicate artifact filename/i,
    );

    const escapeDir = path.join(dir, "escape");
    fs.mkdirSync(escapeDir, { recursive: true });
    fs.writeFileSync(path.join(outside, "Sovrel_0.2.0_x64.msi"), "outside");
    fs.symlinkSync(outside, path.join(escapeDir, "linked-outside"), process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(
      () => generateReleaseManifest({ inputDir: escapeDir, version: "0.2.0", dryRun: true }),
      /outside input directory/i,
    );

    assert.equal(classifyArtifact("release-manifest.json"), null);
    assert.equal(classifyArtifact("SHA256SUMS.txt"), null);
    assert.equal(classifyArtifact("Sovrel_0.2.0_amd64.deb.asc"), null);
    assert.equal(classifyArtifact(".DS_Store"), null);
    assert.equal(classifyArtifact("Sovrel_0.2.0_amd64.AppImage")?.platform, "linux-x86_64");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test(".github/workflows/release.yml satisfies YAML structure, matrix, and security constraints", () => {
  const raw = fs.readFileSync(RELEASE_WORKFLOW_PATH, "utf8");
  const lines = raw.split(/\r?\n/);
  assert.ok(lines.length <= 800, `release.yml must be <= 800 lines (got ${lines.length})`);
  assert.equal(raw.includes("\t"), false, "release.yml must not contain tab characters");

  // Top-level structure & trigger restrictions
  assert.match(raw, /^name:\s*release\b/m);
  assert.match(raw, /^on:\s*$/m);
  assert.match(raw, /^permissions:\s*\n\s+contents:\s*read\b/m);
  assert.match(raw, /\bworkflow_dispatch:\s*$/m);
  assert.match(raw, /\bdry_run:\s*$/m);
  assert.match(raw, /\bchannel:\s*$/m);
  assert.match(raw, /\btags:\s*\n\s+-\s*["']?v\*["']?/m);
  assert.equal(
    /^\s*(?:pull_request|pull_request_target)\s*:/m.test(raw),
    false,
    "release.yml must never trigger on pull_request or pull_request_target",
  );
  assert.equal(/^\s*branches\s*:/m.test(raw), false, "release.yml must never trigger on push branches");

  // 3-platform build matrix, pre-packaging gates, manifest & Draft Release guard
  for (const pattern of [
    /runner:\s*windows-latest\b/,
    /runner:\s*macos-latest\b/,
    /runner:\s*ubuntu-latest\b/,
    /tauri_bundles:\s*msi,nsis\b/,
    /tauri_bundles:\s*dmg,app\b/,
    /tauri_bundles:\s*appimage,deb\b/,
    /node-version:\s*24\b/,
    /dtolnay\/rust-toolchain@stable/,
    /npm run typecheck/,
    /npm run build/,
    /cargo test --manifest-path src-tauri\/Cargo\.toml --lib/,
    /node scripts\/ci-rust-tests\.mjs/,
    /scripts\/generate-release-manifest\.mjs/,
    /SHA256SUMS\.txt/,
    /release-manifest\.json/,
    /gh release create[\s\S]*--draft/,
    /dry_run\s*!=\s*'true'/,
    /NotSigned/,
    /gpg\s+--batch[\s\S]*--detach-sign/,
    /gpg\s+--batch\s+--verify/,
    /trap\s+'rm -rf "\$GNUPGHOME"'\s+EXIT/,
  ]) {
    assert.match(raw, pattern);
  }

  // Security check: ${{ secrets.* }} must never appear inside any `run:` script block
  let inRunBlock = false;
  let runIndent = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const runMatch = /^(\s*)run:\s*(.*)$/.exec(line);
    if (runMatch) {
      const rest = runMatch[2].trim();
      assert.equal(/\$\{\{\s*secrets\./.test(rest), false, `line ${i + 1}: secrets interpolated in run:`);
      inRunBlock = rest === "|" || rest === "|-" || rest === ">" || rest === ">-";
      runIndent = runMatch[1].length;
      continue;
    }
    if (inRunBlock && line.trim() !== "") {
      const indent = /^(\s*)/.exec(line)[1].length;
      if (indent <= runIndent) inRunBlock = false;
      else assert.equal(/\$\{\{\s*secrets\./.test(line), false, `line ${i + 1}: secrets inside run: block`);
    }
  }
});
