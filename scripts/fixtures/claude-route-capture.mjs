#!/usr/bin/env node
// Deterministic Claude CLI stand-in used by route-level attachment tests.
import fs from "node:fs";

const capturePath = process.env.CLAUDE_ROUTE_CAPTURE;
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
});
process.stdin.on("end", () => {
  if (capturePath) fs.writeFileSync(capturePath, input, "utf8");
  setTimeout(() => process.exit(0), 250);
});
