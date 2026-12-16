import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;

test("transcript raw payload is bounded without hiding core tool metadata", async () => {
  const { mapItem, pairToolCalls } = await import(distModule("sessions.js"));
  const call = mapItem(
    {
      type: "function_call",
      id: "call-large",
      call_id: "call-large",
      name: "exec_command",
      arguments: { cmd: "npm test", workdir: "C:\\repo" },
      status: "completed",
    },
    "host-1",
    "C:\\repo",
  );
  const output = mapItem(
    {
      type: "function_call_output",
      id: "output-large",
      call_id: "call-large",
      output: `head\n${"x".repeat(2 * 1024 * 1024)}\ntail`,
    },
    "host-1",
    "C:\\repo",
  );
  const paired = pairToolCalls([call, output])[0]!;

  assert.equal(paired.tool?.command, "npm test");
  assert.equal(paired.tool?.truncated, true);
  assert.ok((paired.tool?.output?.length ?? 0) < 17 * 1024);
  assert.ok(JSON.stringify(paired).length < 64 * 1024);
  assert.ok(JSON.stringify(output.raw).length < 32 * 1024);
  assert.ok(JSON.stringify(paired.raw).length < 32 * 1024);
  assert.match(JSON.stringify(output.raw), /truncated/);
});

test("transcript raw bounding preserves small commands and media", async () => {
  const { mapItem } = await import(distModule("sessions.js"));
  const item = mapItem(
    {
      type: "custom_tool_call",
      id: "patch-1",
      call_id: "patch-1",
      name: "apply_patch",
      input: "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch",
      images: [{ kind: "image", url: "/media/one", name: "one.png" }],
    },
    "host-1",
    "C:\\repo",
  );

  assert.match(JSON.stringify(item.raw), /Begin Patch/);
  assert.match(JSON.stringify(item.raw), /\/media\/one/);
  assert.ok(JSON.stringify(item.raw).length < 32 * 1024);
});
