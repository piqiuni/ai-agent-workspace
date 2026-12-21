import { spawn, execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const execFileAsync = promisify(execFile);
const stampRelativePath = "artifacts/verify-sovrel/build-stamp.json";
const sourceInputs = [
  "package.json",
  "package-lock.json",
  "server/tsconfig.json",
  "server/src",
  "web/tsconfig.json",
  "web/vite.config.ts",
  "web/index.html",
  "web/src",
  "web/public",
];

async function git(root, args) {
  const { stdout } = await execFileAsync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

export async function currentCommit(root = repoRoot) {
  return (await git(root, ["rev-parse", "HEAD"])).trim();
}

export async function sourceFingerprint(root = repoRoot) {
  const { stdout } = await execFileAsync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      ...sourceInputs,
    ],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    },
  );
  const files = [...new Set(stdout.split("\0").filter(Boolean))].sort();
  const digest = createHash("sha256");
  for (const file of files) {
    const bytes = await fsp.readFile(path.join(root, file));
    digest.update(file.replaceAll("\\", "/"));
    digest.update("\0");
    digest.update(bytes);
    digest.update("\0");
  }
  return { sha256: digest.digest("hex"), fileCount: files.length };
}

async function walkFiles(directory, root, files) {
  const entries = await fsp.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Build output contains an unsupported symbolic link: ${path.relative(root, absolute)}`);
    }
    if (entry.isDirectory()) {
      await walkFiles(absolute, root, files);
    } else if (entry.isFile()) {
      files.push(absolute);
    }
  }
}

export async function artifactState(root = repoRoot) {
  const absoluteFiles = [];
  for (const directory of ["server/dist", "web/dist"]) {
    await walkFiles(path.join(root, directory), root, absoluteFiles);
  }
  absoluteFiles.sort();
  if (absoluteFiles.length === 0) throw new Error("build artifacts are missing");
  const tree = createHash("sha256");
  const files = {};
  for (const absolute of absoluteFiles) {
    const relative = path.relative(root, absolute).replaceAll("\\", "/");
    const bytes = await fsp.readFile(absolute);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    files[relative] = sha256;
    tree.update(relative);
    tree.update("\0");
    tree.update(sha256);
    tree.update("\n");
  }
  return { files, treeSha256: tree.digest("hex"), fileCount: absoluteFiles.length };
}

async function runBuild(root) {
  await new Promise((resolve, reject) => {
    const executable = process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : "npm";
    const args =
      process.platform === "win32" ? ["/d", "/s", "/c", "npm run build"] : ["run", "build"];
    const child = spawn(executable, args, {
      cwd: root,
      env: process.env,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`npm run build failed (code=${code}, signal=${signal ?? "none"})`));
      }
    });
  });
}

export async function buildAndStamp(root = repoRoot) {
  const before = await sourceFingerprint(root);
  await runBuild(root);
  const after = await sourceFingerprint(root);
  if (before.sha256 !== after.sha256 || before.fileCount !== after.fileCount) {
    throw new Error("source inputs changed while npm run build was executing");
  }
  const artifacts = await artifactState(root);
  const stamp = {
    schemaVersion: 1,
    builtAt: new Date().toISOString(),
    commitSha: await currentCommit(root),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    sourceFingerprint: before,
    artifactTreeSha256: artifacts.treeSha256,
    artifactFileCount: artifacts.fileCount,
    artifacts: artifacts.files,
  };
  const stampPath = path.join(root, stampRelativePath);
  await fsp.mkdir(path.dirname(stampPath), { recursive: true });
  const temporary = `${stampPath}.${randomUUID()}.tmp`;
  await fsp.writeFile(temporary, `${JSON.stringify(stamp, null, 2)}\n`);
  await fsp.rename(temporary, stampPath);
  return stamp;
}

export async function readBuildStamp(root = repoRoot) {
  const stampPath = path.join(root, stampRelativePath);
  let stamp;
  try {
    stamp = JSON.parse(await fsp.readFile(stampPath, "utf8"));
  } catch (error) {
    throw new Error(
      `build stamp is missing or unreadable; run the verify-sovrel build command first: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (stamp.schemaVersion !== 1) throw new Error("unsupported verify-sovrel build stamp schema");
  return stamp;
}

export async function validateBuildStamp(root = repoRoot) {
  const stamp = await readBuildStamp(root);
  const commitSha = await currentCommit(root);
  if (stamp.commitSha !== commitSha) {
    throw new Error("build stamp commit differs from the current checkout; run build again");
  }
  const currentSource = await sourceFingerprint(root);
  if (
    stamp.sourceFingerprint?.sha256 !== currentSource.sha256 ||
    stamp.sourceFingerprint?.fileCount !== currentSource.fileCount
  ) {
    throw new Error("build stamp source fingerprint differs from the current build inputs; run build again");
  }
  const currentArtifacts = await artifactState(root);
  if (
    stamp.artifactTreeSha256 !== currentArtifacts.treeSha256 ||
    stamp.artifactFileCount !== currentArtifacts.fileCount ||
    JSON.stringify(stamp.artifacts) !== JSON.stringify(currentArtifacts.files)
  ) {
    throw new Error("build artifacts differ from the stamped npm run build output");
  }
  return { stamp, source: currentSource, artifacts: currentArtifacts };
}
