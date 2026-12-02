import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Item } from "../src/lib/api";
import { ToolUsageItem } from "../src/components/TranscriptItem";
import { setLocale } from "../src/i18n/store";

Object.assign(globalThis, { React });

function toolItem(
  type: string,
  tool: NonNullable<Item["tool"]>,
  text: string | null = null,
): Item {
  return { id: `item-${type}`, type, text, tool, raw: null };
}

const execTool = {
  type: "functionCall",
  name: "exec_command",
  namespace: null,
  callId: "call-exec",
  status: "completed",
  arguments: { cmd: "npm test", workdir: "/repo" },
  argumentsText: '{\n  "cmd": "npm test",\n  "workdir": "/repo"\n}',
  command: "npm test",
  cwd: "/repo",
  exitCode: 1,
  durationMs: 1200,
  output: "1 failing test",
  stdout: "1 failing test",
  stderr: null,
  error: null,
  tools: null,
  truncated: false,
};

test("exec tool calls render as 运行了命令 with command, status and bounded output", () => {
  setLocale("zh-CN");
  const markup = renderToStaticMarkup(
    createElement(ToolUsageItem, { item: toolItem("functionCall", execTool, "npm test") }),
  );
  assert.match(markup, /运行了命令/);
  assert.match(markup, /npm test/);
  assert.match(markup, /aria-label="复制命令"/);
  assert.match(markup, /tool-status-dot--bad/);
  assert.match(markup, /退出码 1/);
  assert.match(markup, /1 failing test/);
  assert.match(markup, /\/repo/);
});

test("MCP, custom, web and tool search calls use their own compact labels", () => {
  setLocale("zh-CN");
  const mcp = renderToStaticMarkup(
    createElement(ToolUsageItem, {
      item: toolItem(
        "functionCall",
        {
          ...execTool,
          name: "read_thread",
          namespace: "mcp__codex_app",
          command: null,
          output: '{"turns":[]}',
          stdout: null,
          exitCode: null,
        },
        "read_thread",
      ),
    }),
  );
  assert.match(mcp, /工具调用/);
  assert.match(mcp, /mcp__codex_app/);
  assert.match(mcp, /read_thread/);

  const custom = renderToStaticMarkup(
    createElement(ToolUsageItem, {
      item: toolItem(
        "customToolCall",
        {
          ...execTool,
          name: "apply_patch",
          command: null,
          output: "Done!",
          stdout: null,
          exitCode: null,
        },
        "apply_patch",
      ),
    }),
  );
  assert.match(custom, /自定义工具调用/);

  const web = renderToStaticMarkup(
    createElement(ToolUsageItem, {
      item: toolItem(
        "webSearchCall",
        {
          ...execTool,
          name: "web_search",
          command: null,
          arguments: { query: "tauri dev" },
          argumentsText: '{\n  "query": "tauri dev"\n}',
          output: null,
          stdout: null,
          exitCode: null,
        },
        "web_search",
      ),
    }),
  );
  assert.match(web, /网页搜索/);
  assert.match(web, /tauri dev/);

  const search = renderToStaticMarkup(
    createElement(ToolUsageItem, {
      item: toolItem(
        "toolSearchCall",
        {
          ...execTool,
          name: null,
          command: null,
          arguments: { query: "filesystem tools" },
          argumentsText: '{\n  "query": "filesystem tools"\n}',
          output: null,
          stdout: null,
          exitCode: null,
          tools: ["mcp__fastctx.grep", "mcp__fastctx.read"],
        },
        null,
      ),
    }),
  );
  assert.match(search, /工具搜索/);
  assert.match(search, /filesystem tools/);
  assert.match(search, /2 个工具/);
  assert.match(search, /mcp__fastctx\.grep/);
});

test("the tool card follows the active locale", () => {
  setLocale("en-US");
  const markup = renderToStaticMarkup(
    createElement(ToolUsageItem, { item: toolItem("functionCall", execTool, "npm test") }),
  );
  assert.match(markup, /Ran a command/);
  assert.match(markup, /Copy command/);
  assert.match(markup, /exit 1|Exit code 1/);
  setLocale("zh-CN");
});
