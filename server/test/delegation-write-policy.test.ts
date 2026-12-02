import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type {
  DelegationPermission,
  HostKind,
  WorkspaceKind,
} from "../src/contracts.js";
import {
  describeDelegationWritePolicy,
  resolveDelegationWritePolicy,
} from "../src/delegationWritePolicy.js";

const permissions: DelegationPermission[] = ["readonly", "workspace", "full"];
const hosts: HostKind[] = ["local", "ssh", "ws", "agent"];
const workspaces: WorkspaceKind[] = ["checkout", "worktree"];

describe("delegation write policy", () => {
  test("readonly is always blocked and never writable", () => {
    for (const hostKind of hosts) {
      for (const workspaceKind of workspaces) {
        for (const hasWorktree of [false, true]) {
          const policy = resolveDelegationWritePolicy({
            permission: "readonly",
            hostKind,
            workspaceKind,
            hasWorktree,
          });
          assert.equal(policy.blocked, true);
          assert.equal(policy.writable, false);
          assert.equal(policy.fallback, false);
          assert.equal(policy.worktreeRequired, false);
          assert.equal(policy.sandbox, "read-only");
        }
      }
    }
  });

  test("workspace and full are writable only in an isolated local or SSH worktree", () => {
    for (const permission of ["workspace", "full"] as const) {
      for (const hostKind of ["local", "ssh"] as const) {
        for (const workspaceKind of workspaces) {
          const policy = resolveDelegationWritePolicy({
            permission,
            hostKind,
            workspaceKind,
            hasWorktree: true,
          });
          assert.equal(policy.blocked, false);
          assert.equal(policy.writable, true);
          assert.equal(policy.fallback, false);
          assert.equal(policy.worktreeRequired, true);
          assert.equal(policy.sandbox, "workspace-write");
        }
      }
    }
  });

  test("a writable permission without a worktree degrades to the read-only fallback", () => {
    for (const permission of ["workspace", "full"] as const) {
      for (const hostKind of hosts) {
        for (const workspaceKind of workspaces) {
          const policy = resolveDelegationWritePolicy({
            permission,
            hostKind,
            workspaceKind,
            hasWorktree: false,
          });
          assert.equal(policy.blocked, false);
          assert.equal(policy.writable, false);
          assert.equal(policy.fallback, true);
          assert.equal(policy.worktreeRequired, true);
          assert.equal(policy.sandbox, "read-only");
        }
      }
    }
  });

  test("unsupported Hosts never become writable, even when a worktree is supplied", () => {
    for (const permission of ["workspace", "full"] as const) {
      for (const hostKind of ["ws", "agent"] as const) {
        for (const workspaceKind of workspaces) {
          const policy = resolveDelegationWritePolicy({
            permission,
            hostKind,
            workspaceKind,
            hasWorktree: true,
          });
          assert.equal(policy.writable, false);
          assert.equal(policy.fallback, true);
          assert.equal(policy.sandbox, "read-only");
        }
      }
    }
  });

  test("full never escalates beyond workspace-write and the descriptor stays bounded", () => {
    const observed = new Set<string>();
    for (const permission of permissions) {
      for (const hostKind of hosts) {
        for (const workspaceKind of workspaces) {
          for (const hasWorktree of [false, true]) {
            const policy = resolveDelegationWritePolicy({
              permission,
              hostKind,
              workspaceKind,
              hasWorktree,
            });
            observed.add(policy.sandbox);
            const descriptor = describeDelegationWritePolicy(policy);
            assert.deepEqual(Object.keys(descriptor).sort(), [
              "permission",
              "sandbox",
              "worktreeRequired",
              "writable",
            ]);
            if (policy.writable) assert.equal(policy.sandbox, "workspace-write");
          }
        }
      }
    }
    assert.deepEqual([...observed].sort(), ["read-only", "workspace-write"]);
  });
});
