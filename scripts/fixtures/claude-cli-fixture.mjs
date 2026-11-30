#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
const resumeIndex = args.indexOf("--resume");
const nativeId = resumeIndex >= 0 ? args[resumeIndex + 1] : "";
const configDir = process.env.CLAUDE_CONFIG_DIR;
const cwd = process.cwd();
if (!configDir || !nativeId || args.slice(0, 2).join(" ") !== "--resume " + nativeId) {
  console.error("fixture requires: --resume <nativeId> and CLAUDE_CONFIG_DIR");
  process.exit(2);
}

const projectDir = path.join(configDir, "projects", "fixture-project");
const transcript = path.join(projectDir, `${nativeId}.jsonl`);
fs.mkdirSync(projectDir, { recursive: true, mode: 0o700 });
if (!fs.existsSync(transcript)) {
  fs.writeFileSync(transcript, `${JSON.stringify({
    type: "user",
    uuid: `fixture-user-${nativeId}`,
    timestamp: new Date().toISOString(),
    cwd,
    message: { role: "user", content: [{ type: "text", text: "fixture resume" }] },
  })}\n`, { mode: 0o600 });
}

process.stdout.write(`CLAUDE_FIXTURE_READY ${nativeId}\n`);
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  const prompt = line.trim();
  if (!prompt) return;
  const now = new Date().toISOString();
  fs.appendFileSync(transcript, `${JSON.stringify({
    type: "user", uuid: `fixture-user-${Date.now()}`, timestamp: now, cwd,
    message: { role: "user", content: [{ type: "text", text: prompt }] },
  })}\n${JSON.stringify({
    type: "assistant", uuid: `fixture-assistant-${Date.now()}`, timestamp: new Date().toISOString(), cwd,
    message: { role: "assistant", content: [{ type: "text", text: `fixture:${prompt}` }] },
  })}\n`);
  process.stdout.write(`CLAUDE_FIXTURE_REPLY fixture:${prompt}\n`);
  if (process.env.CLAUDE_FIXTURE_EXIT_AFTER_INPUT === "1") process.exit(0);
});
