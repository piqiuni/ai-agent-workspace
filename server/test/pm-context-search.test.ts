import assert from "node:assert/strict";
import { test } from "node:test";
import {
  contextRef, previewContextSelection, resolveContextSelection, searchContext, sourceHash,
} from "../src/pm/context/search.js";
import type { ContextSource } from "../src/pm/context/types.js";

const source = (projectId: string, text = "same title content"): ContextSource => ({
  projectId, ref: contextRef(projectId, "document", "same.md"), kind: "document",
  scope: "project", title: "Same title", href: "same.md", digest: sourceHash(text), text,
});

test("context search isolates same-named project documents and disabled candidates", () => {
  const first = source("one");
  const second = source("two");
  assert.deepEqual(searchContext("one", [first, second], [], "content").candidates.map(item => item.ref), [first.ref]);
  const overlay = { sourceRef: first.ref, sourceDigest: first.digest, disabled: true,
    correction: null, scope: "project" as const, revision: 1 };
  assert.equal(searchContext("one", [first], [overlay]).total, 0);
  assert.equal(searchContext("one", [first], [overlay], "", true).total, 1);
});

test("preview budget includes headers and identifies truncation without mutating original text", () => {
  const original = source("one", "a".repeat(20_000));
  const before = structuredClone(original);
  const preview = previewContextSelection("user", "one", [original], [], [original.ref], 256);
  assert.equal(preview.text.length, 256);
  assert.equal(preview.truncated, true);
  assert.deepEqual(original, before);
  assert.ok(preview.text.includes(original.ref));
});

test("delivery rejects changed, deleted, cross-project, cross-user and expired sources", () => {
  const first = source("one");
  const preview = previewContextSelection("user", "one", [first], [], [first.ref], 6000, 1000);
  assert.equal(resolveContextSelection("user", "one", preview.id, [first], [], 1001).id, preview.id);
  assert.throws(() => resolveContextSelection("other", "one", preview.id, [first], [], 1001), /not found/);
  assert.throws(() => resolveContextSelection("user", "two", preview.id, [first], [], 1001), /not found/);
  assert.throws(() => resolveContextSelection("user", "one", preview.id, [], [], 1001), /revoked/);
  assert.throws(() => resolveContextSelection("user", "one", preview.id, [source("one", "changed")], [], 1001), /changed/);
  assert.throws(() => resolveContextSelection("user", "one", preview.id, [first], [], 601001), /expired/);
});

test("candidate disable or correction invalidates an existing preview; stale overlays do not transfer", () => {
  const first = source("one");
  const preview = previewContextSelection("user", "one", [first], [], [first.ref]);
  const overlay = { sourceRef: first.ref, sourceDigest: first.digest, disabled: false,
    correction: "A correction", scope: "experience" as const, revision: 1 };
  assert.throws(() => resolveContextSelection("user", "one", preview.id, [first], [overlay]), /changed/);
  assert.throws(() => previewContextSelection("user", "one", [first], [{ ...overlay, disabled: true }], [first.ref]), /disabled/);
  const next = source("one", "replacement");
  assert.equal(searchContext("one", [next], [overlay]).candidates[0]?.correction, null);
});
