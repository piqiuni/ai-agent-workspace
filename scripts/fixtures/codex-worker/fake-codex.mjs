#!/usr/bin/env node
// Deterministic `codex exec` stand-in for the Gateway worker acceptance tests.
// It never contacts a model and writes only inside the directories it receives.

import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const fixtureModeArg = args.find((arg) => arg.startsWith("--fixture-mode="));
const mode =
  fixtureModeArg !== undefined
    ? fixtureModeArg.slice("--fixture-mode=".length)
    : process.env.FAKE_CODEX_WORKER_MODE || "ok";
const resultIndex = args.indexOf("-o");
const resultPath = resultIndex >= 0 ? args[resultIndex + 1] : "";
const cwdIndex = args.indexOf("-C");
const cwd = cwdIndex >= 0 ? args[cwdIndex + 1] : process.cwd();

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdin += chunk;
});
process.stdin.on("end", async () => {
  if (mode === "cancel") {
    process.stdout.write("worker waiting for cancellation\n");
    setInterval(() => {}, 1_000);
    return;
  }
  if (mode === "fail") {
    process.stderr.write("fixture worker failed deliberately\n");
    process.exit(2);
  }
  if (mode === "write") {
    const requested = stdin.match(/worker-[a-z0-9-]+\.txt/i)?.[0];
    const markerName = requested ?? "worker-write.txt";
    const marker = path.join(cwd, ".ai-agent-workspace", markerName);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, "fixture worker wrote this file\n", { mode: 0o600 });
  }
  process.stdout.write(`worker cwd=${cwd}\n`);
  process.stdout.write("debug api_key=fixture-secret-value\n");
  process.stdout.write("Authorization: Bearer fixture-secret-token\n");
  process.stdout.write(`worker prompt bytes=${Buffer.byteLength(stdin)}\n`);
  process.stdout.write("working through fixture steps\n");
  process.stdout.write("tokens used\n1,234\n");
  if (mode !== "missing-result" && resultPath) {
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    const lines = [
      "# fixture result",
      "",
      "status: succeeded",
      "changed_files: []",
      "commands: [fixture]",
      "tests: [fixture]",
      "",
    ];
    for (let index = 0; index < 40; index += 1) {
      lines.push(`- fixture detail ${index + 1}`);
    }
    fs.writeFileSync(resultPath, lines.join("\n"), { mode: 0o600 });
  }
  process.exit(0);
});
