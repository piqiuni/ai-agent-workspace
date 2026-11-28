import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const resourceRoot = path.join(repoRoot, "src-tauri", "resources", "gateway");
const nodeModulesRoot = path.join(repoRoot, "node_modules");
const bundledModules = path.join(resourceRoot, "node_modules");

function npmProductionPaths() {
  const npmCli =
    process.env.npm_execpath ??
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  return execFileSync(
    process.execPath,
    [npmCli, "ls", "--omit=dev", "--all", "--parseable"],
    { cwd: repoRoot, encoding: "utf8" },
  )
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => path.resolve(entry))
    .filter((entry) => entry !== repoRoot && entry.startsWith(`${nodeModulesRoot}${path.sep}`));
}

function copyProductionDependencies() {
  for (const source of npmProductionPaths()) {
    const relative = path.relative(nodeModulesRoot, source);
    const destination = path.join(bundledModules, relative);
    copyDirectory(source, destination);
  }
}

function copyDirectory(source, destination) {
  if (!fs.existsSync(source)) {
    throw new Error(`Build output is missing: ${source}`);
  }
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) {
      copyDirectory(from, to);
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to);
    }
  }
}

try {
  fs.mkdirSync(path.join(resourceRoot, "runtime"), { recursive: true });
  fs.mkdirSync(path.join(resourceRoot, "server"), { recursive: true });
  fs.copyFileSync(
    process.execPath,
    path.join(resourceRoot, "runtime", process.platform === "win32" ? "node.exe" : "node"),
  );
  copyDirectory(path.join(repoRoot, "server", "dist"), path.join(resourceRoot, "server", "dist"));
  copyDirectory(path.join(repoRoot, "web", "dist"), path.join(resourceRoot, "web"));
  copyProductionDependencies();
  console.log(`Prepared Tauri Gateway resources at ${resourceRoot}`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
