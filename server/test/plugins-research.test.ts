import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { validatePluginManifest } from "../src/plugins/schema.js";
import { negotiatePluginCompatibility } from "../src/plugins/pluginCompatibility.js";
import { pluginManifestDigest } from "../src/plugins/projectGrantService.js";
import { projectExtensionRegistry } from "../../web/src/lib/projectExtensionRegistry.js";
import { searchContext, sourceHash, contextRef } from "../src/pm/context/search.js";

const manifest = JSON.parse(fs.readFileSync(
  new URL("../../examples/plugins/research/plugin.json", import.meta.url), "utf8"));

test("research declaration requires new host and rejects unbounded/executable page options", () => {
  const result = validatePluginManifest(manifest);
  assert.ok(result.valid, JSON.stringify(result.errors));
  assert.equal(negotiatePluginCompatibility(result.plugin!, { hostApiVersion: "1.0.0" }).compatible, false);
  assert.equal(negotiatePluginCompatibility(result.plugin!, { hostApiVersion: "1.1.0" }).compatible, true);
  assert.equal(validatePluginManifest({ ...manifest,
    requires: { ...manifest.requires, minHostApiVersion: "1.0.0" },
  }).valid, false);
  for (const view of [
    { kind: "script", query: "research-paper" },
    { kind: "project-context", query: "x".repeat(201) },
    { kind: "project-context", query: "" },
    { kind: "project-context", query: "research-paper", url: "https://invalid.example" },
  ]) {
    assert.equal(validatePluginManifest({ ...manifest,
      projectPages: [{ ...manifest.projectPages[0], view }],
    }).valid, false);
  }
});

test("offline research projections are removable, project isolated and retain Markdown facts", () => {
  const plugin = validatePluginManifest(manifest).plugin!;
  const sampleUrls = ["literature.md", "experiment.md"].map(filename =>
    new URL(`../../examples/plugins/research/samples/${filename}`, import.meta.url));
  const original = sampleUrls.map(url => fs.readFileSync(url, "utf8"));
  const sources = original.map((text, index) => ({
    ref: contextRef("research", "document", String(index)), projectId: "research",
    kind: "document" as const, scope: "project" as const, title: ["Papers", "Reports"][index]!,
    digest: sourceHash(text), href: ["literature.md", "experiment.md"][index]!, text,
  }));
  const digest = pluginManifestDigest(plugin);
  const response = { projectId: "research", plugins: [plugin], manifests: [{ pluginId: plugin.id, digest }],
    grants: [{ grantId: "grant", projectId: "research", pluginId: plugin.id, namespace: plugin.namespace,
      permissions: plugin.permissions, manifestDigest: digest, status: "active" as const,
      grantedAt: 1, revokedAt: null, revision: 1 }] };
  assert.equal(projectExtensionRegistry({ ...response, grants: [] }, "research", {}).projectPages.length, 0);
  assert.equal(projectExtensionRegistry(response, "ordinary", {}).projectPages.length, 0);
  assert.equal(projectExtensionRegistry(response, "research", { [plugin.id]: false }).projectPages.length, 0);
  assert.equal(projectExtensionRegistry({ ...response, plugins: [] }, "research", {}).projectPages.length, 0);
  assert.equal(projectExtensionRegistry({ ...response, grants: response.grants.map(grant =>
    ({ ...grant, status: "revoked" as const })) }, "research", {}).projectPages.length, 0);
  const pages = projectExtensionRegistry(response, "research", {}).projectPages;
  assert.equal(pages.length, 2);
  const papers = searchContext("research", sources, [], pages[0]!.view!.query);
  assert.match(papers.candidates[0]!.excerpt, /Reading status: reading/);
  assert.match(searchContext("research", sources, [], pages[1]!.view!.query).candidates[0]!.excerpt,
    /retrieval-baseline/);
  assert.deepEqual(sampleUrls.map(url => fs.readFileSync(url, "utf8")), original);
  assert.equal(searchContext("ordinary", sources, [], "").total, 0);
});
