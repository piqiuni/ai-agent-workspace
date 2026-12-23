import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { HostRow } from "../src/db.js";
import { uploadRemoteFile } from "../src/mobile/composer/remoteUpload.js";

const HOST: HostRow = {
  id: "host-remote-upload",
  userId: "user-remote-upload",
  config: {
    name: "Remote upload fixture",
    kind: "ssh",
    sshTarget: "fixture.invalid",
    enabled: true,
  },
  createdAt: 1,
  updatedAt: 1,
};

function tempFile(name: string, data: Buffer): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-remote-upload-"));
  const file = path.join(root, name);
  fs.writeFileSync(file, data);
  return file;
}

function fixtureSpawn(script: string, extraArgs: string[]): typeof spawn {
  return ((_command, _args, options) =>
    spawn(process.execPath, ["-e", script, ...extraArgs], options)) as typeof spawn;
}

test("remote upload streams the file with backpressure and returns the remote path", async () => {
  const sourceBytes = Buffer.alloc(160 * 1024);
  for (let index = 0; index < sourceBytes.length; index += 1) {
    sourceBytes[index] = index % 251;
  }
  const source = tempFile("source.bin", sourceBytes);
  const output = path.join(path.dirname(source), "remote.bin");
  const script = `
    const fs = require('node:fs');
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => {
      fs.writeFileSync(process.argv[1], Buffer.concat(chunks));
      process.stdout.write('/home/user/.codex-hub-uploads/photo.png');
    });
  `;
  const result = await uploadRemoteFile({
    host: HOST,
    remoteName: "photo.png",
    filePath: source,
    sizeBytes: sourceBytes.byteLength,
    options: {
      spawnFn: fixtureSpawn(script, [output]),
      stdoutLimitBytes: 1024,
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.stdout, "/home/user/.codex-hub-uploads/photo.png");
  assert.deepEqual(fs.readFileSync(output), sourceBytes);
});

test("remote upload bounds timeout and stdout without blocking the event loop", async () => {
  const sourceBytes = Buffer.alloc(1024, 0x61);
  const source = tempFile("source.bin", sourceBytes);
  const hanging = await uploadRemoteFile({
    host: HOST,
    remoteName: "photo.png",
    filePath: source,
    sizeBytes: sourceBytes.byteLength,
    options: {
      timeoutMs: 25,
      spawnFn: fixtureSpawn("process.stdin.resume(); setInterval(() => {}, 1000);", []),
    },
  });
  assert.equal(hanging.ok, false);
  assert.equal(hanging.timedOut, true);

  const overflowing = await uploadRemoteFile({
    host: HOST,
    remoteName: "photo.png",
    filePath: source,
    sizeBytes: sourceBytes.byteLength,
    options: {
      stdoutLimitBytes: 16,
      spawnFn: fixtureSpawn(
        "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('x'.repeat(64)));",
        [],
      ),
    },
  });
  assert.equal(overflowing.ok, false);
  assert.match(overflowing.stderr, /stdout exceeded/i);
});
