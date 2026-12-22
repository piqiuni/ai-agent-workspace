#!/usr/bin/env node
import fs from "node:fs";
import process from "node:process";

const names = [];
for (let index = 2; index < process.argv.length; index += 1) {
  if (process.argv[index] === "--env") {
    const name = process.argv[index + 1];
    if (!name) throw new Error("--env requires an environment variable name");
    names.push(name);
    index += 1;
  } else {
    throw new Error(`Unknown argument: ${process.argv[index]}`);
  }
}

let output = fs.readFileSync(0, "utf8");
for (const name of names) {
  const value = process.env[name];
  if (value && value.length >= 4) {
    output = output.replaceAll(value, "[REDACTED]");
  }
}
process.stdout.write(output);
