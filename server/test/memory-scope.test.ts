import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { HostPathSemantics } from "../src/contracts.js";
import { HostDisabledError } from "../src/hostDisabled.js";
import { readWorkspaceMemoryDocuments } from "../src/memoryRead.js";
import {
  bindWorkspaceMemoryDocument,
  buildMemoryDiff,
  buildMemoryDiffIntent,
  buildWorkspaceMemoryIndex,
  memoryContentHash,
  memoryDocumentDescriptors,
  parseProjectMemory,
} from "../src/memoryScope.js";
import { applyWorkspaceMemory, MemoryApplyError } from "../src/memoryWrite.js";

function semantics(): HostPathSemantics {
  return {
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: os.homedir(),
  };
}

test("memory descriptors separate instructions, facts and the user index", () => {
  const descriptors = memoryDocumentDescriptors();
  assert.deepEqual(
    descriptors.map((entry) => [entry.kind, entry.relativePath, entry.authority]),
    [
      ["rules", "AGENTS.md", "instruction"],
      ["project_memory", "PROJECT_MEMORY.md", "fact_and_decision"],
      ["user_memory_index", "MEMORY.md", "index"],
    ],
  );
  const rules = descriptors[0]!;
  assert.equal(rules.writable, false);
  assert.equal(rules.entryMetadata.required, false);
  const memory = descriptors[1]!;
  assert.equal(memory.entryMetadata.required, true);
  assert.deepEqual(memory.entryMetadata.fields, ["source", "date", "appliesTo"]);
  const index = descriptors[2]!;
  assert.equal(index.scope, "user");
  assert.equal(index.readable, false);
  assert.match(index.unresolvedReason ?? "", /verified Workspace/);
  assert.ok(descriptors.every((entry) => !entry.automaticWrite && entry.writable === false));
});

test("project memory entries carry provenance and stale markers", () => {
  const parsed = parseProjectMemory(
    [
      "# PROJECT MEMORY",
      "",
      "## Gateway lifecycle",
      "- source: docs/adr/0003-gateway-lifecycle.md",
      "- date: 2026-11-29",
      "- applies-to: gateway lifecycle",
      "",
      "## Old approval rule",
      "- source: docs/progress.md",
      "- date: 2026-11-01",
      "- applies_to: approval",
      "- status: stale",
      "- stale_reason: replaced by native approval replay",
      "",
      "## Broken entry",
      "- date: 2026-13-01",
      "- applies-to: anything",
      "",
      "```md",
      "## Not an entry",
      "```",
    ].join("\n"),
  );
  assert.equal(parsed.entries.length, 2);
  assert.deepEqual(parsed.entries[0], {
    id: "project_memory:1",
    title: "Gateway lifecycle",
    source: "docs/adr/0003-gateway-lifecycle.md",
    date: "2026-11-29",
    appliesTo: "gateway lifecycle",
    status: "active",
    staleReason: null,
    line: 3,
  });
  assert.equal(parsed.entries[1]?.status, "stale");
  assert.equal(parsed.entries[1]?.staleReason, "replaced by native approval replay");
  assert.equal(parsed.diagnostics[0]?.reason, "missing_metadata");
  assert.deepEqual(parsed.diagnostics[0]?.missing, ["source"]);
  assert.equal(parsed.diagnostics.length, 1);
});

test("memory document binding accepts only canonical names inside one workspace", () => {
  const context = {
    workspaceId: "workspace-a",
    root: process.platform === "win32" ? "C:\\work\\a" : "/work/a",
    semantics: semantics(),
  };
  const resolved = bindWorkspaceMemoryDocument("AGENTS.md", context);
  assert.equal(resolved.endsWith("AGENTS.md"), true);
  for (const invalid of ["../AGENTS.md", "/etc/passwd", "docs/memory.md", "MEMORY.md"]) {
    assert.throws(() => bindWorkspaceMemoryDocument(invalid, context), /AGENTS\.md or PROJECT_MEMORY/);
  }
});

test("index reports missing documents without inventing entries", () => {
  const index = buildWorkspaceMemoryIndex({
    workspaceId: "workspace-a",
    projectId: "project-a",
    hostId: "host-a",
    root: "/work/a",
    computedAt: 1234,
    reads: [
      {
        name: "AGENTS.md",
        status: "missing",
        bytes: null,
        truncated: false,
        text: null,
        error: null,
      },
      {
        name: "PROJECT_MEMORY.md",
        status: "missing",
        bytes: null,
        truncated: false,
        text: null,
        error: null,
      },
    ],
  });
  assert.equal(index.revision, "memory-index-v1");
  assert.equal(index.computedAt, 1234);
  assert.equal(index.entries.length, 0);
  assert.deepEqual(index.documents.map((entry) => entry.status), ["missing", "missing"]);
  assert.equal(index.userIndex.status, "unresolved");
  assert.deepEqual(index.boundaries, {
    crossProjectReads: false,
    crossHostReads: false,
    userHomeReads: false,
    fileWrites: false,
    providerCalls: false,
  });
});

test("local adapter reads bounded canonical files only", async () => {
  const root = path.join(os.tmpdir(), `memory-scope-${crypto.randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(
    path.join(root, "AGENTS.md"),
    "# Rules\n\nOnly read within the workspace.\n",
  );
  fs.writeFileSync(
    path.join(root, "PROJECT_MEMORY.md"),
    "## Decision\n- source: docs/progress.md\n- date: 2026-11-29\n- applies-to: memory\n",
  );
  fs.writeFileSync(path.join(root, "notes.md"), "not indexed");

  const reads = await readWorkspaceMemoryDocuments(
    { name: "memory fixture", kind: "local" },
    { workspaceId: "workspace-a", root, semantics: semantics() },
  );
  assert.deepEqual(reads.map((entry) => [entry.name, entry.status]), [
    ["AGENTS.md", "present"],
    ["PROJECT_MEMORY.md", "present"],
  ]);
  assert.equal(reads[0]?.text?.includes("Only read within the workspace."), true);
  assert.equal(reads[1]?.text?.includes("applies-to: memory"), true);

  fs.writeFileSync(path.join(root, "PROJECT_MEMORY.md"), "x".repeat(70_000));
  const truncated = await readWorkspaceMemoryDocuments(
    { name: "memory fixture", kind: "local" },
    { workspaceId: "workspace-a", root, semantics: semantics() },
    {},
    ["PROJECT_MEMORY.md"],
  );
  assert.equal(truncated[0]?.truncated, true);
  assert.equal(truncated[0]?.bytes, 70_000);
  assert.equal(truncated[0]?.text?.length, 65_536);

  fs.rmSync(root, { recursive: true, force: true });
});

test("SSH adapter seam parses bounded results", async () => {
  const reads = await readWorkspaceMemoryDocuments(
    { name: "ssh fixture", kind: "ssh", sshTarget: "fixture@example" },
    {
      workspaceId: "workspace-a",
      root: "/work/a",
      semantics: { platform: "posix", caseSensitivity: "sensitive", homePath: "/home/u" },
    },
    {
      runRemoteAsync: async () => ({
        ok: true,
        stdout:
          "@@MEMORY:AGENTS.md:present:6\nrules\n@@MEMORYEND:AGENTS.md\n" +
          "@@MEMORY:PROJECT_MEMORY.md:symlink\n",
        stderr: "",
        code: 0,
        timedOut: false,
      }),
    },
  );
  assert.equal(reads[0]?.status, "present");
  assert.equal(reads[0]?.text, "rules\n");
  assert.equal(reads[1]?.status, "error");
  assert.equal(reads[1]?.error, "symlink_not_allowed");
});

test("diff intent stays blocked and never claims write authority", () => {
  const diff = buildMemoryDiff("a\nb", "a\nc");
  assert.equal(diff.changed, true);
  assert.deepEqual(diff.lines.map((line) => line.kind), ["context", "removed", "added"]);

  const intent = buildMemoryDiffIntent({
    workspaceId: "workspace-a",
    projectId: "project-a",
    hostId: "host-a",
    document: "PROJECT_MEMORY.md",
    current: "a\nb",
    proposed: "a\nc",
  });
  assert.equal(intent.apply, "blocked");
  assert.equal(intent.writeAuthority, "none");
  assert.equal(intent.automaticWrite, false);
  assert.equal(intent.requiresHumanConfirmation, true);
  assert.equal(intent.currentReadable, true);
  assert.equal(intent.diff.changed, true);
  assert.equal(intent.baseline.state, "present");
  assert.equal(intent.baseline.hash, memoryContentHash("a\nb"));
  assert.equal(intent.proposedHash, memoryContentHash("a\nc"));
  assert.deepEqual(intent.applyEndpoint, {
    method: "POST",
    path: "/api/workspaces/workspace-a/memory/apply",
    requiresBaselineHash: true,
  });

  const unreadable = buildMemoryDiffIntent({
    workspaceId: "workspace-a",
    projectId: null,
    hostId: "host-a",
    document: "AGENTS.md",
    current: null,
    proposed: "rules",
  });
  assert.equal(unreadable.currentReadable, false);
  assert.equal(unreadable.diff.truncated, true);
  assert.equal(unreadable.diff.lines.length, 0);
});

test("confirmed apply writes PROJECT_MEMORY.md atomically with an audit", async () => {
  const root = path.join(os.tmpdir(), `memory-apply-${crypto.randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  const before = [
    "# PROJECT MEMORY",
    "",
    "## Old decision",
    "- source: docs/progress.md",
    "- date: 2026-11-30",
    "- applies-to: memory",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(root, "PROJECT_MEMORY.md"), before);

  const after = [
    "# PROJECT MEMORY",
    "",
    "## Applied decision",
    "- source: docs/development-plan.md",
    "- date: 2026-12-02",
    "- applies-to: memory apply",
    "",
  ].join("\n");
  const receipt = await applyWorkspaceMemory(
    { name: "memory apply fixture", kind: "local" },
    {
      workspaceId: "workspace-a",
      projectId: "project-a",
      hostId: "host-a",
      root,
      semantics: semantics(),
    },
    {
      document: "PROJECT_MEMORY.md",
      content: after,
      baselineHash: memoryContentHash(before),
    },
  );

  assert.equal(receipt.revision, "memory-apply-v1");
  assert.equal(receipt.applied, true);
  assert.equal(receipt.confirmation, "explicit_user_confirmation");
  assert.equal(receipt.writeAuthority, "confirmed_user");
  assert.equal(receipt.automaticWrite, false);
  assert.equal(receipt.audit.previouslyPresent, true);
  assert.equal(receipt.audit.oldHash, memoryContentHash(before));
  assert.equal(receipt.audit.newHash, memoryContentHash(after));
  assert.equal(receipt.audit.entryCount, 1);
  assert.equal(fs.readFileSync(path.join(root, "PROJECT_MEMORY.md"), "utf8"), after);
  assert.equal(
    fs.readdirSync(root).filter((entry) => entry.includes(".tmp")).length,
    0,
  );

  const repeated = await applyWorkspaceMemory(
    { name: "memory apply fixture", kind: "local" },
    { workspaceId: "workspace-a", root, semantics: semantics() },
    {
      document: "PROJECT_MEMORY.md",
      content: before,
      baselineHash: memoryContentHash(before),
    },
  ).catch((error: unknown) => error);
  assert.ok(repeated instanceof MemoryApplyError);
  assert.equal(repeated.code, "baseline_mismatch");
  assert.equal(fs.readFileSync(path.join(root, "PROJECT_MEMORY.md"), "utf8"), after);

  fs.rmSync(path.join(root, "PROJECT_MEMORY.md"));
  const created = await applyWorkspaceMemory(
    { name: "memory apply fixture", kind: "local" },
    { workspaceId: "workspace-a", root, semantics: semantics() },
    {
      document: "PROJECT_MEMORY.md",
      content: "# created\n",
      baselineHash: "missing",
    },
  );
  assert.equal(created.audit.previouslyPresent, false);
  assert.equal(created.audit.oldHash, null);
  assert.equal(fs.readFileSync(path.join(root, "PROJECT_MEMORY.md"), "utf8"), "# created\n");

  fs.rmSync(root, { recursive: true, force: true });
});

test("apply rejects stale baselines and instruction files without writing", async () => {
  const root = path.join(os.tmpdir(), `memory-apply-stale-${crypto.randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "PROJECT_MEMORY.md"), "current\n");
  fs.writeFileSync(path.join(root, "AGENTS.md"), "rules\n");

  const stale = await applyWorkspaceMemory(
    { name: "memory apply fixture", kind: "local" },
    { workspaceId: "workspace-a", root, semantics: semantics() },
    {
      document: "PROJECT_MEMORY.md",
      content: "replacement\n",
      baselineHash: memoryContentHash("older\n"),
    },
  ).catch((error: unknown) => error);
  assert.ok(stale instanceof MemoryApplyError);
  assert.equal(stale.code, "baseline_mismatch");
  assert.equal(stale.currentHash, memoryContentHash("current\n"));
  assert.equal(fs.readFileSync(path.join(root, "PROJECT_MEMORY.md"), "utf8"), "current\n");

  const rules = await applyWorkspaceMemory(
    { name: "memory apply fixture", kind: "local" },
    { workspaceId: "workspace-a", root, semantics: semantics() },
    {
      document: "AGENTS.md",
      content: "changed rules\n",
      baselineHash: memoryContentHash("rules\n"),
    },
  ).catch((error: unknown) => error);
  assert.ok(rules instanceof MemoryApplyError);
  assert.equal(rules.code, "rules_not_writable");
  assert.equal(fs.readFileSync(path.join(root, "AGENTS.md"), "utf8"), "rules\n");

  fs.rmSync(root, { recursive: true, force: true });
});

test("apply rejects symbolic-link targets that could escape the workspace", async () => {
  if (process.platform === "win32") return;
  const root = path.join(os.tmpdir(), `memory-apply-link-${crypto.randomUUID()}`);
  const outside = path.join(os.tmpdir(), `memory-apply-outside-${crypto.randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const outsideFile = path.join(outside, "PROJECT_MEMORY.md");
  fs.writeFileSync(outsideFile, "outside\n");
  fs.symlinkSync(outsideFile, path.join(root, "PROJECT_MEMORY.md"));

  const blocked = await applyWorkspaceMemory(
    { name: "memory apply fixture", kind: "local" },
    { workspaceId: "workspace-a", root, semantics: semantics() },
    {
      document: "PROJECT_MEMORY.md",
      content: "replacement\n",
      baselineHash: memoryContentHash("outside\n"),
    },
  ).catch((error: unknown) => error);
  assert.ok(blocked instanceof MemoryApplyError);
  assert.equal(blocked.code, "target_symlink");
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "outside\n");

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

test("apply re-checks a disabled Host and serializes concurrent confirms", async () => {
  const root = path.join(os.tmpdir(), `memory-apply-race-${crypto.randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  const before = "initial\n";
  fs.writeFileSync(path.join(root, "PROJECT_MEMORY.md"), before);

  const disabled = await applyWorkspaceMemory(
    { name: "memory apply fixture", kind: "local", enabled: false },
    { workspaceId: "workspace-a", root, semantics: semantics() },
    {
      document: "PROJECT_MEMORY.md",
      content: "disabled\n",
      baselineHash: memoryContentHash(before),
    },
  ).catch((error: unknown) => error);
  assert.ok(disabled instanceof HostDisabledError);
  assert.equal(disabled.code, "conflict");
  assert.equal(fs.readFileSync(path.join(root, "PROJECT_MEMORY.md"), "utf8"), before);

  const after = "once\n";
  const attempts = await Promise.all([
    applyWorkspaceMemory(
      { name: "memory apply fixture", kind: "local" },
      { workspaceId: "workspace-a", root, semantics: semantics() },
      {
        document: "PROJECT_MEMORY.md",
        content: after,
        baselineHash: memoryContentHash(before),
      },
    ).catch((error: unknown) => error),
    applyWorkspaceMemory(
      { name: "memory apply fixture", kind: "local" },
      { workspaceId: "workspace-a", root, semantics: semantics() },
      {
        document: "PROJECT_MEMORY.md",
        content: after,
        baselineHash: memoryContentHash(before),
      },
    ).catch((error: unknown) => error),
  ]);
  assert.equal(attempts.filter((entry) => !(entry instanceof Error)).length, 1);
  assert.equal(attempts.filter((entry) => entry instanceof MemoryApplyError).length, 1);
  assert.equal(
    (attempts.find((entry) => entry instanceof MemoryApplyError) as MemoryApplyError).code,
    "baseline_mismatch",
  );
  assert.equal(fs.readFileSync(path.join(root, "PROJECT_MEMORY.md"), "utf8"), after);

  fs.rmSync(root, { recursive: true, force: true });
});

test("apply refuses a target overwritten after the reviewed baseline", async () => {
  const root = path.join(os.tmpdir(), `memory-apply-cas-${crypto.randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  const target = path.join(root, "PROJECT_MEMORY.md");
  const before = "reviewed\n";
  fs.writeFileSync(target, before);

  const raced = await applyWorkspaceMemory(
    { name: "memory apply fixture", kind: "local" },
    { workspaceId: "workspace-a", root, semantics: semantics() },
    {
      document: "PROJECT_MEMORY.md",
      content: "proposed\n",
      baselineHash: memoryContentHash(before),
    },
    {},
    {
      revalidate: () => {
        // Simulate an external writer between the initial read and rename.
        fs.writeFileSync(target, "external\n");
      },
    },
  ).catch((error: unknown) => error);

  assert.ok(raced instanceof MemoryApplyError);
  assert.equal(raced.code, "baseline_mismatch");
  assert.equal(raced.currentHash, memoryContentHash("external\n"));
  assert.equal(fs.readFileSync(target, "utf8"), "external\n");

  fs.rmSync(root, { recursive: true, force: true });
});

test("apply refuses a target replaced by a symlink after the baseline read", async () => {
  if (process.platform === "win32") return;
  const root = path.join(os.tmpdir(), `memory-apply-swap-${crypto.randomUUID()}`);
  const outside = path.join(os.tmpdir(), `memory-apply-swap-out-${crypto.randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const target = path.join(root, "PROJECT_MEMORY.md");
  const outsideFile = path.join(outside, "PROJECT_MEMORY.md");
  fs.writeFileSync(target, "reviewed\n");
  fs.writeFileSync(outsideFile, "outside\n");

  const raced = await applyWorkspaceMemory(
    { name: "memory apply fixture", kind: "local" },
    { workspaceId: "workspace-a", root, semantics: semantics() },
    {
      document: "PROJECT_MEMORY.md",
      content: "proposed\n",
      baselineHash: memoryContentHash("reviewed\n"),
    },
    {},
    {
      revalidate: () => {
        fs.rmSync(target);
        fs.symlinkSync(outsideFile, target);
      },
    },
  ).catch((error: unknown) => error);

  assert.ok(raced instanceof MemoryApplyError);
  assert.equal(raced.code, "target_symlink");
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "outside\n");

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

test("apply refuses a workspace root swapped to a symlink", async () => {
  if (process.platform === "win32") return;
  const root = path.join(os.tmpdir(), `memory-apply-root-${crypto.randomUUID()}`);
  const moved = path.join(os.tmpdir(), `memory-apply-root-moved-${crypto.randomUUID()}`);
  const outside = path.join(os.tmpdir(), `memory-apply-root-out-${crypto.randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(root, "PROJECT_MEMORY.md"), "reviewed\n");
  fs.writeFileSync(path.join(outside, "PROJECT_MEMORY.md"), "outside\n");

  const raced = await applyWorkspaceMemory(
    { name: "memory apply fixture", kind: "local" },
    { workspaceId: "workspace-a", root, semantics: semantics() },
    {
      document: "PROJECT_MEMORY.md",
      content: "proposed\n",
      baselineHash: memoryContentHash("reviewed\n"),
    },
    {},
    {
      revalidate: () => {
        fs.renameSync(root, moved);
        fs.symlinkSync(outside, root);
      },
    },
  ).catch((error: unknown) => error);

  assert.ok(raced instanceof MemoryApplyError);
  assert.equal(raced.code, "path_outside_scope");
  assert.equal(fs.readFileSync(path.join(outside, "PROJECT_MEMORY.md"), "utf8"), "outside\n");

  fs.rmSync(root, { force: true });
  fs.rmSync(moved, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

test("apply lock file fails closed and reclaims only a stale lock", async () => {
  const root = path.join(os.tmpdir(), `memory-apply-lock-${crypto.randomUUID()}`);
  const target = path.join(root, "PROJECT_MEMORY.md");
  const lock = path.join(root, ".PROJECT_MEMORY.md.apply.lock");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(target, "reviewed\n");
  fs.writeFileSync(lock, "another-gateway\n");

  const blocked = await applyWorkspaceMemory(
    { name: "memory apply fixture", kind: "local" },
    { workspaceId: "workspace-a", root, semantics: semantics() },
    {
      document: "PROJECT_MEMORY.md",
      content: "proposed\n",
      baselineHash: memoryContentHash("reviewed\n"),
    },
    { lockTimeoutMs: 60 },
  ).catch((error: unknown) => error);

  assert.ok(blocked instanceof MemoryApplyError);
  assert.equal(blocked.code, "write_failed");
  assert.equal(blocked.message, "memory_write_lock_timeout");
  assert.equal(fs.readFileSync(target, "utf8"), "reviewed\n");

  // An abandoned lock older than lockStaleMs is reclaimed, never ignored.
  const stale = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, stale, stale);
  const receipt = await applyWorkspaceMemory(
    { name: "memory apply fixture", kind: "local" },
    { workspaceId: "workspace-a", root, semantics: semantics() },
    {
      document: "PROJECT_MEMORY.md",
      content: "proposed\n",
      baselineHash: memoryContentHash("reviewed\n"),
    },
  );
  assert.equal(receipt.applied, true);
  assert.equal(fs.readFileSync(target, "utf8"), "proposed\n");
  assert.equal(fs.existsSync(lock), false);

  fs.rmSync(root, { recursive: true, force: true });
});

test("SSH apply script resolves the registered root and re-hashes before mv", async () => {
  const content = "# remote\n";
  let command: string[] = [];
  const receipt = await applyWorkspaceMemory(
    { name: "ssh fixture", kind: "ssh", sshTarget: "fixture@example" },
    {
      workspaceId: "workspace-a",
      root: "/work/a",
      semantics: { platform: "posix", caseSensitivity: "sensitive", homePath: "/home/u" },
    },
    {
      document: "PROJECT_MEMORY.md",
      content,
      baselineHash: "missing",
    },
    {
      runRemoteAsync: async (_config, args) => {
        command = args;
        return {
          ok: true,
          stdout: `@@MEMORYAPPLY:ok:missing:${memoryContentHash(content)}:\n`,
          stderr: "",
          code: 0,
          timedOut: false,
        };
      },
    },
  );
  assert.equal(receipt.applied, true);
  assert.equal(command[4], "/work/a");
  assert.equal(command[5], "/work/a");
  const script = command[2]!;
  assert.match(script, /real=\$\(cd -P "\$root"/);
  assert.match(script, /pwd -P/);
  assert.match(script, /"\$real" != "\$registered"/);
  assert.match(script, /mkdir -- "\$lock"/);
  const finalHash = script.indexOf("confirmed=$(hash_file");
  const replace = script.indexOf("mv -f");
  assert.ok(finalHash >= 0 && replace > finalHash);

  const outside = await applyWorkspaceMemory(
    { name: "ssh fixture", kind: "ssh", sshTarget: "fixture@example" },
    {
      workspaceId: "workspace-a",
      root: "/work/a",
      semantics: { platform: "posix", caseSensitivity: "sensitive", homePath: "/home/u" },
    },
    { document: "PROJECT_MEMORY.md", content, baselineHash: "missing" },
    {
      runRemoteAsync: async () => ({
        ok: false,
        stdout: "@@MEMORYAPPLY:outside:/elsewhere\n",
        stderr: "",
        code: 12,
        timedOut: false,
      }),
    },
  ).catch((error: unknown) => error);
  assert.ok(outside instanceof MemoryApplyError);
  assert.equal(outside.code, "path_outside_scope");

  const locked = await applyWorkspaceMemory(
    { name: "ssh fixture", kind: "ssh", sshTarget: "fixture@example" },
    {
      workspaceId: "workspace-a",
      root: "/work/a",
      semantics: { platform: "posix", caseSensitivity: "sensitive", homePath: "/home/u" },
    },
    { document: "PROJECT_MEMORY.md", content, baselineHash: "missing" },
    {
      runRemoteAsync: async () => ({
        ok: false,
        stdout: "",
        stderr: "",
        code: 13,
        timedOut: false,
      }),
    },
  ).catch((error: unknown) => error);
  assert.ok(locked instanceof MemoryApplyError);
  assert.equal(locked.code, "write_failed");
  assert.equal(locked.message, "memory_write_lock_timeout");
});
