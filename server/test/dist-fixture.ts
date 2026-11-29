import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const repo = path.resolve(import.meta.dirname, "..", "..");
const sourceDir = path.join(repo, "server", "src");
const outDir = path.join(repo, "server", "dist");
const entryFile = path.join(outDir, "index.js");

function newestMtime(dir: string, extension: string): number {
  let newest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() || !entry.name.endsWith(extension)) continue;
    newest = Math.max(newest, fs.statSync(path.join(dir, entry.name)).mtimeMs);
  }
  return newest;
}

/**
 * Return a compiled `server/dist` for this test process.
 *
 * Test files run as parallel processes and import from `server/dist`, while
 * `tsc` truncates every output before writing it. Two emits at once expose a
 * module with missing exports, and a late emit kills a server spawned from that
 * directory. So a process emits into its own fixture directory unless the
 * shared emit already postdates its sources - which `npm test` guarantees by
 * running `build:server` first.
 */
export function prepareServerDist(): string {
  if (fs.existsSync(entryFile) && newestMtime(outDir, ".js") > newestMtime(sourceDir, ".ts")) {
    return outDir;
  }
  const fixtureDir = path.join(outDir, "fixtures", String(process.pid));
  execFileSync(
    process.execPath,
    ["node_modules/typescript/bin/tsc", "-p", "server/tsconfig.json", "--outDir", fixtureDir],
    { cwd: repo, stdio: "ignore" },
  );
  return fixtureDir;
}
