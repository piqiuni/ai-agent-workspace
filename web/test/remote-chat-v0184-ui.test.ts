import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionSummary } from "../src/lib/api";
import { api } from "../src/lib/api";
import { configureHubClient, createHubClient } from "../src/lib/api/core";
import { mergeStreamSessionSummary } from "../src/views/console/streamSessionSummary";
import {
  ArtifactPanel,
  formatArtifactDisplayPath,
} from "../src/components/ArtifactPanel";
import { TranscriptStore } from "../src/lib/transcriptStore";

Object.assign(globalThis, { React });

test("v0.1.84: mergeStreamSessionSummary preserves monotonic updatedAt and real titles", () => {
  const sixHoursAgo = Date.now() - 6 * 3600_000;
  const twoDaysAgo = Date.now() - 48 * 3600_000;
  const current: SessionSummary = {
    id: "01a2b431-demo",
    title: "检查交互资产库开发情况",
    cwd: "/homes/250404017/interactive-nav-platform",
    nativeProjectId: null,
    projectId: null,
    source: "codex",
    updatedAt: sixHoursAgo,
    createdAt: twoDaysAgo,
    status: "idle",
    model: "gpt-6.3-astra",
    reasoningEffort: "max",
    preview: null,
    liveOwner: null,
    ownership: "unknown",
    rolloutPath: null,
  };

  const merged = mergeStreamSessionSummary(current, {
    ...current,
    title: "Untitled session",
    updatedAt: twoDaysAgo,
  });
  assert.equal(merged.updatedAt, sixHoursAgo);
  assert.equal(merged.title, "检查交互资产库开发情况");

  const mergedAgy = mergeStreamSessionSummary(
    { ...current, id: "agy:12345678", title: "你直接合并分支，开始按计划执行" },
    { ...current, id: "agy:12345678", title: "AGY · 12345678", updatedAt: twoDaysAgo },
  );
  assert.equal(mergedAgy.updatedAt, sixHoursAgo);
  assert.equal(mergedAgy.title, "你直接合并分支，开始按计划执行");
});

test("v0.1.84: formatArtifactDisplayPath and ArtifactPanel shorten remote cwd paths while keeping full title", () => {
  assert.equal(
    formatArtifactDisplayPath(
      "/homes/250404017/interactive-nav-platform/src/sim/scene.py",
      "/homes/250404017/interactive-nav-platform",
    ),
    "src/sim/scene.py",
  );
  assert.equal(
    formatArtifactDisplayPath("/etc/nginx/sites-enabled/default.conf", "/homes/user/app"),
    "…/sites-enabled/default.conf",
  );

  const store = new TranscriptStore();
  store.reset([
    {
      id: "t1",
      status: "completed",
      startedAt: 1,
      completedAt: 2,
      durationMs: 1,
      error: null,
      items: [
        {
          id: "fc1",
          type: "fileChange",
          text: null,
          media: [],
          raw: {
            changes: [
              {
                path: "/homes/250404017/interactive-nav-platform/src/sim/scene.py",
                diff: "+print('ok')\n",
              },
            ],
          },
        },
      ],
    },
  ]);

  const html = renderToStaticMarkup(
    createElement(ArtifactPanel, {
      session: {
        id: "01a2-demo",
        title: "Remote Codex",
        cwd: "/homes/250404017/interactive-nav-platform",
        nativeProjectId: null,
        projectId: null,
        source: "codex",
        updatedAt: 1000,
        createdAt: 1000,
        status: "idle",
        model: "gpt-6.3-astra",
        reasoningEffort: null,
        preview: null,
        liveOwner: null,
        ownership: "unknown",
        rolloutPath: null,
      },
      structure: store.getStructure(),
      store,
      approvals: [],
      approvalBusyId: null,
      onApprovalDecision: () => {},
      onClose: () => {},
      hostId: "zgca",
      hostKind: "ssh",
      preview: null,
      onClearPreview: () => {},
      onOpenMedia: () => {},
    }),
  );
  assert.match(html, /title="\/homes\/250404017\/interactive-nav-platform\/src\/sim\/scene\.py"/);
  assert.match(html, />src\/sim\/scene\.py<\/span>/);
  assert.match(html, /data-local-path="\/homes\/250404017\/interactive-nav-platform\/src\/sim\/scene\.py"/);
});

test("v0.1.84: api.agySend forwards cwd in request JSON body", async () => {
  let capturedBody: Record<string, unknown> | null = null;
  configureHubClient(
    createHubClient({
      baseUrl: "http://127.0.0.1:8060/api",
      fetcher: (async (_url: unknown, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(JSON.stringify({ ok: true, mode: "acp" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch,
    }),
  );
  try {
    await api.agySend("zgca", "agy:1234", "hello", { cwd: "/homes/demo/proj" });
    assert.equal(capturedBody?.["cwd"], "/homes/demo/proj");
  } finally {
    configureHubClient(createHubClient());
  }
});
