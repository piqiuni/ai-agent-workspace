import assert from "node:assert/strict";
import {
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { RegularFileReadError, readBoundedRegularFile } from "../src/protectedFile.js";
import { windowsFileAclIsProtectedForHandle } from "../src/windowsFileAcl.js";
import { protectTestFile } from "./testFilePermissions.js";

test(
  "Windows ACL evidence is bound to the already-open file identity",
  { skip: process.platform !== "win32" },
  () => {
    const dir = mkdtempSync(path.join(tmpdir(), "relay-acl-race-"));
    try {
      const original = path.join(dir, "original.key");
      const replacement = path.join(dir, "replacement.key");
      const moved = path.join(dir, "moved.key");
      writeFileSync(original, Buffer.alloc(32, 1));
      protectTestFile(original);
      writeFileSync(replacement, Buffer.alloc(32, 2));
      protectTestFile(replacement);

      const fd = openSync(original, "r");
      const identity = fstatSync(fd, { bigint: true });
      try {
        assert.equal(
          windowsFileAclIsProtectedForHandle(original, {
            dev: identity.dev,
            ino: identity.ino,
          }),
          true,
        );
        renameSync(original, moved);
        renameSync(replacement, original);
        assert.equal(
          windowsFileAclIsProtectedForHandle(original, {
            dev: identity.dev,
            ino: identity.ino,
          }),
          false,
          "a protected replacement with a different file ID must not validate the open descriptor",
        );
      } finally {
        closeSync(fd);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "Windows inherited ACLs fail closed for protected file reads",
  { skip: process.platform !== "win32" },
  () => {
    const dir = mkdtempSync(path.join(tmpdir(), "relay-acl-negative-"));
    try {
      const file = path.join(dir, "inherited.key");
      writeFileSync(file, Buffer.alloc(32, 3));
      assert.throws(
        () =>
          readBoundedRegularFile(file, {
            minBytes: 32,
            maxBytes: 64,
            requireProtected: true,
          }),
        (error: unknown) =>
          error instanceof RegularFileReadError && error.reason === "permissions",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
