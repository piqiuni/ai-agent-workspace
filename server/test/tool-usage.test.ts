import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;

test("function_call keeps name, namespace, arguments and call_id", async () => {
  const { mapItem } = await import(distModule("sessions.js"));
  const item = mapItem(
    {
      type: "function_call",
      id: "fc_1",
      name: "exec_command",
      namespace: "mcp__codex_app",
      arguments: JSON.stringify({ cmd: "npm run typecheck", workdir: "/repo" }),
      call_id: "call_1",
      status: "completed",
    },
    "host-1",
    "/repo",
  );

  assert.equal(item.type, "functionCall");
  assert.equal(item.text, "npm run typecheck");
  assert.equal(item.tool?.name, "exec_command");
  assert.equal(item.tool?.namespace, "mcp__codex_app");
  assert.equal(item.tool?.callId, "call_1");
  assert.equal(item.tool?.command, "npm run typecheck");
  assert.equal(item.tool?.cwd, "/repo");
  assert.deepEqual(item.tool?.arguments, { cmd: "npm run typecheck", workdir: "/repo" });
});

test("function_call_output pairs by call_id and never becomes message text", async () => {
  const { mapItem, pairToolCalls } = await import(distModule("sessions.js"));
  const call = mapItem(
    {
      type: "function_call",
      id: "fc_2",
      name: "exec_command",
      arguments: '{"cmd":"echo hello"}',
      call_id: "call_2",
      status: "completed",
    },
    "host-1",
    "/repo",
  );
  const output = mapItem(
    {
      type: "function_call_output",
      id: "fco_2",
      call_id: "call_2",
      output: [
        { type: "input_text", text: "Wall time: 0.2 seconds\nProcess exited with code 2\nOutput:" },
        { type: "input_text", text: "boom" },
      ],
    },
    "host-1",
    "/repo",
  );

  assert.equal(output.type, "functionCallOutput");
  assert.equal(output.text, null);
  const paired = pairToolCalls([call, output]);
  assert.equal(paired.length, 1);
  assert.equal(paired[0]?.type, "functionCall");
  assert.equal(paired[0]?.text, "echo hello");
  assert.match(paired[0]?.tool?.output ?? "", /boom/);
  assert.equal(paired[0]?.tool?.exitCode, 2);
  assert.equal(paired[0]?.tool?.durationMs, 200);
});

test("tool output is bounded to 16 KiB and marked truncated", async () => {
  const { mapItem, pairToolCalls } = await import(distModule("sessions.js"));
  const call = mapItem(
    {
      type: "function_call",
      id: "fc_big",
      name: "grep",
      arguments: '{"pattern":"needle","path":"/repo"}',
      call_id: "call_big",
    },
    "host-1",
    "/repo",
  );
  const output = mapItem(
    {
      type: "function_call_output",
      id: "fco_big",
      call_id: "call_big",
      output: "x".repeat(40_000),
    },
    "host-1",
    "/repo",
  );
  const paired = pairToolCalls([call, output]);
  const tool = paired[0]?.tool;
  assert.equal(paired.length, 1);
  assert.equal(tool?.truncated, true);
  assert.match(tool?.output ?? "", /\[truncated 23616 chars of 40000\]/);
  assert.ok((tool?.output?.length ?? 0) < 17 * 1024);
});

test("custom, web search and tool search calls are normalized", async () => {
  const { mapItem, pairToolCalls } = await import(distModule("sessions.js"));
  const custom = mapItem(
    {
      type: "custom_tool_call",
      id: "ctc_1",
      status: "completed",
      call_id: "call_patch",
      name: "apply_patch",
      input: "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch",
    },
    "host-1",
    "/repo",
  );
  const customOutput = mapItem(
    {
      type: "custom_tool_call_output",
      id: "ctco_1",
      call_id: "call_patch",
      output: "Done!",
    },
    "host-1",
    "/repo",
  );
  const web = mapItem(
    {
      type: "web_search_call",
      id: "ws_1",
      status: "completed",
      action: { type: "search", query: "tauri dev", queries: ["tauri dev"] },
    },
    "host-1",
    "/repo",
  );
  const webItem = mapItem(
    { type: "WebSearch", id: "ws_1", query: "tauri dev", action: { type: "search" } },
    "host-1",
    "/repo",
  );
  const search = mapItem(
    {
      type: "tool_search_call",
      id: "tsc_1",
      call_id: "call_search",
      status: "completed",
      arguments: { query: "filesystem tools" },
    },
    "host-1",
    "/repo",
  );
  const searchOutput = mapItem(
    {
      type: "tool_search_output",
      id: "tso_1",
      call_id: "call_search",
      tools: [
        {
          type: "namespace",
          name: "mcp__fastctx",
          tools: [{ type: "function", name: "grep" }, { type: "function", name: "read" }],
        },
      ],
    },
    "host-1",
    "/repo",
  );

  assert.equal(custom.type, "customToolCall");
  assert.equal(custom.tool?.name, "apply_patch");
  assert.match(custom.tool?.argumentsText ?? "", /Begin Patch/);
  assert.equal(web.type, "webSearchCall");
  assert.match(web.tool?.argumentsText ?? "", /tauri dev/);
  assert.equal(search.type, "toolSearchCall");
  assert.equal(search.tool?.callId, "call_search");

  assert.equal(pairToolCalls([custom, customOutput]).length, 1);
  assert.equal(pairToolCalls([custom, customOutput])[0]?.tool?.output, "Done!");
  assert.equal(pairToolCalls([web, webItem]).length, 1);
  assert.equal(pairToolCalls([web, webItem])[0]?.type, "webSearchCall");
  assert.match(pairToolCalls([web, webItem])[0]?.tool?.argumentsText ?? "", /tauri dev/);
  const pairedSearch = pairToolCalls([search, searchOutput]);
  assert.equal(pairedSearch.length, 1);
  assert.deepEqual(pairedSearch[0]?.tool?.tools, ["mcp__fastctx.grep", "mcp__fastctx.read"]);
});

test("rollout scan keeps one row per tool call and absorbs app-server duplicates", async () => {
  const { scanRollout } = await import(distModule("rollout.js"));
  const lines = [
    {
      timestamp: "2026-11-27T03:20:00.000Z",
      type: "event_msg",
      payload: { type: "task_started", turn_id: "turn-tools" },
    },
    {
      timestamp: "2026-11-27T03:20:01.000Z",
      type: "response_item",
      payload: {
        type: "function_call",
        id: "fc_exec",
        name: "exec_command",
        arguments: '{"cmd":"npm test"}',
        call_id: "call_exec",
        status: "completed",
        turn_id: "turn-tools",
      },
    },
    {
      timestamp: "2026-11-27T03:20:02.000Z",
      type: "response_item",
      payload: {
        type: "function_call_output",
        id: "fco_exec",
        call_id: "call_exec",
        output: "Process exited with code 0\nOutput:\nok",
        turn_id: "turn-tools",
      },
    },
    {
      timestamp: "2026-11-27T03:20:03.000Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-tools",
        item: {
          type: "CommandExecution",
          id: "call_exec",
          command: ["pwsh", "-Command", "npm test"],
          cwd: "/repo",
          status: "completed",
          aggregated_output: "Process exited with code 0\nOutput:\nok",
          exit_code: 0,
          duration: { secs: 1, nanos: 0 },
        },
      },
    },
    {
      timestamp: "2026-11-27T03:20:04.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        id: "ctc_patch",
        status: "completed",
        call_id: "call_patch",
        name: "apply_patch",
        input: "*** Begin Patch\n*** End Patch",
        turn_id: "turn-tools",
      },
    },
    {
      timestamp: "2026-11-27T03:20:05.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call_output",
        id: "ctco_patch",
        call_id: "call_patch",
        output: "Done!",
        turn_id: "turn-tools",
      },
    },
    {
      timestamp: "2026-11-27T03:20:06.000Z",
      type: "response_item",
      payload: {
        type: "web_search_call",
        id: "ws_1",
        status: "completed",
        action: { type: "search", query: "tauri" },
        turn_id: "turn-tools",
      },
    },
    {
      timestamp: "2026-11-27T03:20:07.000Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-tools",
        item: { type: "WebSearch", id: "ws_1", query: "tauri", action: { type: "search" } },
      },
    },
    {
      timestamp: "2026-11-27T03:20:08.000Z",
      type: "response_item",
      payload: {
        type: "tool_search_call",
        id: "tsc_1",
        call_id: "call_search",
        status: "completed",
        arguments: { query: "files" },
        turn_id: "turn-tools",
      },
    },
    {
      timestamp: "2026-11-27T03:20:09.000Z",
      type: "response_item",
      payload: {
        type: "tool_search_output",
        id: "tso_1",
        call_id: "call_search",
        tools: [{ type: "function", name: "glob" }],
        turn_id: "turn-tools",
      },
    },
    {
      timestamp: "2026-11-27T03:20:10.000Z",
      type: "event_msg",
      payload: { type: "task_complete", turn_id: "turn-tools" },
    },
  ].map((entry) => JSON.stringify(entry));

  const snapshot = scanRollout(lines.join("\n"), "host-1", "/repo");
  const turn = snapshot.turns.find((entry) => entry.id === "turn-tools");
  assert.equal(turn?.items.length, 4);
  assert.deepEqual(turn?.items.map((item) => item.type), [
    "functionCall",
    "customToolCall",
    "webSearchCall",
    "toolSearchCall",
  ]);
  assert.match(turn?.items[0]?.tool?.output ?? "", /ok/);
  assert.equal(turn?.items[0]?.tool?.exitCode, 0);
  assert.equal(turn?.items[1]?.tool?.output, "Done!");
  assert.equal(turn?.items[3]?.tool?.tools?.[0], "glob");
});

test("mapTurn folds call and output items in one pass", async () => {
  const { mapTurn } = await import(distModule("sessions.js"));
  const turn = mapTurn(
    {
      id: "turn-1",
      status: "completed",
      items: [
        {
          type: "function_call",
          id: "fc_1",
          name: "exec_command",
          arguments: '{"cmd":"pwd"}',
          call_id: "call_1",
        },
        { type: "function_call_output", id: "fco_1", call_id: "call_1", output: "/repo\n" },
      ],
    },
    "host-1",
    "/repo",
  );
  assert.equal(turn.items.length, 1);
  assert.equal(turn.items[0]?.type, "functionCall");
  assert.equal(turn.items[0]?.tool?.output, "/repo\n");
});

test("an aborted turn marks an unfinished tool call as interrupted", async () => {
  const { scanRollout } = await import(distModule("rollout.js"));
  const lines = [
    {
      timestamp: "2026-11-27T03:20:00.000Z",
      type: "event_msg",
      payload: { type: "task_started", turn_id: "turn-abort" },
    },
    {
      timestamp: "2026-11-27T03:20:01.000Z",
      type: "response_item",
      payload: {
        type: "function_call",
        id: "fc_abort",
        name: "exec_command",
        arguments: '{"cmd":"npm test"}',
        call_id: "call_abort",
        status: "in_progress",
        turn_id: "turn-abort",
      },
    },
    {
      timestamp: "2026-11-27T03:20:02.000Z",
      type: "event_msg",
      payload: { type: "turn_aborted", turn_id: "turn-abort" },
    },
  ].map((entry) => JSON.stringify(entry));
  const snapshot = scanRollout(lines.join("\n"), "host-1", "/repo");
  const turn = snapshot.turns.find((entry) => entry.id === "turn-abort");
  assert.equal(turn?.status, "interrupted");
  assert.equal(turn?.items[0]?.tool?.status, "interrupted");
});
