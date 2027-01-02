import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

if (process.platform !== "win32") process.exit(0);

const repo = path.resolve(import.meta.dirname, "..");
const source = path.join(repo, "server", "src", "windowsFiniteProcessExecutor.cs");
const output = path.join(repo, "server", "dist", "windowsFiniteProcessExecutor.exe");
const compiler = [
  "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
  "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe",
].find((candidate) => fs.existsSync(candidate));
if (!compiler) throw new Error("Windows C# compiler is unavailable");

fs.mkdirSync(path.dirname(output), { recursive: true });
execFileSync(compiler, [
  "/nologo",
  "/optimize+",
  "/target:exe",
  "/platform:anycpu",
  `/out:${output}`,
  source,
], { stdio: "inherit" });
console.log(`[finite-executor] built ${path.relative(repo, output)}`);
