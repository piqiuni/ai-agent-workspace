import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { HostConfig } from "../src/db.js";
import {
  buildWorkspaceReadOnlyPreview,
  WorkspacePreviewError,
} from "../src/workspacePreview.js";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-preview-"));

test.after(async () => {
  await rm(temp, { recursive: true, force: true });
});

function localConfig(): HostConfig {
  return {
    name: "preview fixture",
    kind: "local",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: temp,
  };
}

test("unverified Workspace gets a bounded metadata preview without write authority", async () => {
  const root = path.join(temp, "repo");
  await fs.promises.mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(path.join(root, "README.md"), "fixture");

  const preview = await buildWorkspaceReadOnlyPreview(
    {
      workspaceId: "workspace-1",
      hostId: "host-1",
      cwd: root,
      mapping: {
        state: "unverified",
        errorCode: "path_unverified",
        error: "fixture has not been verified",
      },
    },
    localConfig(),
  );

  assert.equal(preview.readOnly, true);
  assert.equal(preview.pathAuthority, "preview_only");
  assert.equal(preview.writeAuthority, "none");
  assert.equal(preview.verification.state, "unverified");
  assert.equal(preview.verification.errorCode, "path_unverified");
  assert.equal(preview.summary.directoryCount, 1);
  assert.equal(preview.summary.fileCount, 1);
  assert.deepEqual(
    preview.entries.map((entry) => entry.name).sort(),
    ["README.md", "src"],
  );
  assert.equal("path" in (preview.entries[0] as object), false);
  assert.equal(preview.boundaries.fileContents, false);
  assert.equal(preview.boundaries.sessionAuthority, false);
  assert.equal(preview.boundaries.writeAuthority, false);
});

test("preview rejects broad roots and unsupported Host kinds", async () => {
  await assert.rejects(
    buildWorkspaceReadOnlyPreview(
      {
        workspaceId: "workspace-root",
        hostId: "host-1",
        cwd: path.parse(temp).root,
        mapping: null,
      },
      localConfig(),
    ),
    (error: unknown) =>
      error instanceof WorkspacePreviewError &&
      error.code === "invalid_path" &&
      error.status === 403,
  );

  await assert.rejects(
    buildWorkspaceReadOnlyPreview(
      {
        workspaceId: "workspace-escape",
        hostId: "host-1",
        cwd: `${path.join(temp, "repo")}${path.sep}..${path.sep}elsewhere`,
        mapping: null,
      },
      localConfig(),
    ),
    (error: unknown) =>
      error instanceof WorkspacePreviewError &&
      error.code === "invalid_path" &&
      error.status === 400,
  );

  await assert.rejects(
    buildWorkspaceReadOnlyPreview(
      {
        workspaceId: "workspace-ws",
        hostId: "host-ws",
        cwd: "/srv/repo",
        mapping: null,
      },
      {
        name: "ws fixture",
        kind: "ws",
        wsUrl: "https://example.invalid",
      },
    ),
    (error: unknown) =>
      error instanceof WorkspacePreviewError &&
      error.code === "platform_unsupported",
  );
});

test("SSH preview passes the registered cwd to the bounded runner once", async () => {
  const calls: string[][] = [];
  const preview = await buildWorkspaceReadOnlyPreview(
    {
      workspaceId: "workspace-ssh",
      hostId: "host-ssh",
      cwd: "/home/dev/repo",
      mapping: null,
    },
    {
      name: "ssh fixture",
      kind: "ssh",
      sshTarget: "dev@example.invalid",
    },
    {
      runRemoteAsync: async (_config, command) => {
        calls.push(command);
        return {
          ok: true,
          stdout: JSON.stringify({
            path: "/home/dev/repo",
            parentPath: "/home/dev",
            homePath: "/home/dev",
            entries: [
              {
                name: "src",
                path: "/home/dev/repo/src",
                kind: "dir",
                size: null,
                mtimeMs: 1,
              },
            ],
            truncated: false,
          }),
          stderr: "",
          code: 0,
          timedOut: false,
        };
      },
    },
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.includes("/home/dev/repo"), true);
  assert.equal(preview.cwd, "/home/dev/repo");
  assert.equal(preview.summary.directoryCount, 1);
  assert.equal(preview.boundaries.arbitraryPathInput, false);
});
