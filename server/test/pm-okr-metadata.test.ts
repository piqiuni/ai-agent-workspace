import assert from "node:assert/strict";
import test from "node:test";
import { parseOkrDocument } from "../src/pm/okr/parser.js";

const parse = (content: string) => parseOkrDocument({ projectId: "p", relativePath: "docs/okr/2020-Q1.md", content });
test("old OKR documents stay active without inferred domains or archive dates", () => {
  const doc = parse("# 2020 Q1 OKR\n## O-1 Objective\n### KR-1 Count\n");
  assert.equal(doc.domain, null);
  assert.equal(doc.archived, false);
});
test("metadata is explicit before objectives and excludes fenced examples", () => {
  const doc = parse("```yaml\ndomain: Hidden\narchived: true\n```\ndomain: Research\narchived: true\n## O-1 Goal\ndomain: Ignored\n");
  assert.equal(doc.domain, "Research");
  assert.equal(doc.archived, true);
  assert.deepEqual(doc.diagnostics, []);
  assert.deepEqual(parse("domain: One\ndomain: Two\narchived: perhaps\n").diagnostics, ["duplicate_domain", "invalid_archived"]);
  assert.ok(parse("domain: [invalid]\n").diagnostics.includes("invalid_domain"));
});
