import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { prepareImageStudioArchive } from "../src/imageStudio/archive.js";

test("Image Studio archive streams large files in bounded chunks without monopolizing the event loop", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "image-studio-stream-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }));
  const absolutePath = path.join(root, "large.png");
  const content = Buffer.alloc(8 * 1024 * 1024);
  for (let offset = 0; offset < content.length; offset += 4096) {
    content.fill((offset / 4096) & 0xff, offset, offset + 4096);
  }
  fs.writeFileSync(absolutePath, content);

  const plan = await prepareImageStudioArchive(["large"], () => ({
    id: "large",
    batchId: "stream-batch",
    absolutePath,
    filename: "large.png",
  }));

  let ticks = 0;
  let maxGap = 0;
  let previousTick = performance.now();
  const interval = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - previousTick);
    previousTick = now;
    ticks += 1;
  }, 5);
  let streamedBytes = 0;
  let maxChunk = 0;
  let chunks = 0;
  try {
    for await (const chunk of plan.stream) {
      streamedBytes += chunk.byteLength;
      maxChunk = Math.max(maxChunk, chunk.byteLength);
      chunks += 1;
    }
  } finally {
    clearInterval(interval);
    await plan.close();
  }

  assert.equal(streamedBytes, plan.contentLength);
  assert.equal(plan.itemCount, 1);
  assert.ok(chunks >= 128, `expected bounded reads, received ${chunks} chunks`);
  assert.ok(maxChunk <= 64 * 1024, `unexpected ${maxChunk}-byte chunk`);
  assert.ok(ticks >= 2, `event loop only ticked ${ticks} time(s)`);
  assert.ok(maxGap < 1000, `event loop stalled for ${Math.round(maxGap)} ms`);
});
