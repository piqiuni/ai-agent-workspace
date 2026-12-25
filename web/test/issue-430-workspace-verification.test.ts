import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ApiError,
  api,
  type Host,
  type PathMapping,
  type Workspace,
} from "../src/lib/api";
import {
  describeWorkspaceVerification,
  localizedWorkspaceError,
  workspaceLaunchGate,
} from "../src/lib/workspaceVerification";
import {
  canonicalWorkspacePath,
  dedupeWorkspaces,
} from "../src/lib/workspaceIdentity";
import { groupHostWorkspaces } from "../src/lib/projectGroups";
import { setLocale, tNow } from "../src/i18n/store";

Object.assign(globalThis, { React });
setLocale("en-US");

const { PaseoHostTree } = await import("../src/components/rail/PaseoHostTree");
const { WorkspaceDirectoryPreview } = await import(
  "../src/components/rail/WorkspaceDirectoryPreview"
);
const {
  loadWorkspaceSnapshot,
  setWorkspaceStateAuthUser,
  subscribeWorkspaceState,
  refreshWorkspaceState,
  verifyWorkspaceAndRefresh,
} = await import("../src/lib/workspaceState");

function host(
  id: string,
  name: string,
  overrides: Partial<Host> = {},
): Host {
  return {
    id,
    name,
    kind: "ssh",
    status: "online",
    enabled: true,
    lastSeenAt: null,
    error: null,
    serverVersion: null,
    ...overrides,
  };
}

function mapping(
  workspace: Workspace,
  state: PathMapping["state"] = "verified",
  overrides: Partial<PathMapping> = {},
): PathMapping {
  return {
    id: `mapping-${workspace.id}`,
    hostId: workspace.hostId,
    workspaceId: workspace.id,
    localRoot: null,
    hostRoot: state === "verified" ? workspace.cwd : null,
    state,
    platform: "win32",
    caseSensitivity: "insensitive",
    homePath: null,
    verifiedAt: state === "verified" ? 1 : null,
    errorCode: state === "failed" ? "path_unverified" : null,
    error:
      state === "failed"
        ? "workspace root has not been verified on this Host"
        : null,
    ...overrides,
  };
}

function workspace(
  id: string,
  hostId: string,
  cwd: string,
  verification: Workspace["verification"] = null,
  verificationContext: Workspace["verificationContext"] = null,
): Workspace {
  return {
    id,
    projectId: null,
    hostId,
    cwd,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
    verification,
    verificationContext,
  };
}

test("Issue #430 canonical dedupe keeps one root per Host and the verified row", () => {
  const raw = [
    workspace("unverified", "win", "C:\\Projects\\AI创作", null),
    workspace(
      "verified",
      "win",
      "c:/projects/AI创作/",
      mapping(workspace("verified", "win", "c:/projects/AI创作/")),
    ),
    workspace("remote", "zgca", "c:/projects/AI创作/", mapping(
      workspace("remote", "zgca", "c:/projects/AI创作/"),
      "unverified",
      { hostRoot: null, verifiedAt: null },
    )),
  ];
  assert.equal(
    canonicalWorkspacePath("C:\\Projects\\AI创作\\"),
    canonicalWorkspacePath("c:/projects/AI创作"),
  );
  const deduped = dedupeWorkspaces(raw);
  assert.equal(deduped.length, 2);
  assert.equal(deduped.find((entry) => entry.hostId === "win")?.id, "verified");
  assert.equal(deduped.find((entry) => entry.hostId === "zgca")?.id, "remote");
});

test("Issue #430 same-named roots on different Hosts stay distinct and visibly attributed", () => {
  const win = host("win", "win", {
    kind: "local",
    platform: "win32",
    caseSensitivity: "insensitive",
  });
  const zgca = host("zgca", "zgca", {
    kind: "ssh",
    platform: "posix",
    caseSensitivity: "sensitive",
  });
  const workspaces = [
    workspace(
      "ws-win",
      win.id,
      "C:\\Projects\\AI创作",
      mapping(workspace("ws-win", win.id, "C:\\Projects\\AI创作")),
    ),
    workspace(
      "ws-zgca",
      zgca.id,
      "/home/gestalt/AI创作",
      null,
    ),
  ];
  const nodes = groupHostWorkspaces(
    [win, zgca],
    new Map(),
    new Map(),
    [],
    { workspaces },
  );
  const htmlByHost = renderToStaticMarkup(
    createElement(PaseoHostTree, {
      hostNodes: nodes,
      sidebarGrouping: "by-host",
      selectedWorkspaceKey: null,
      collapsedHosts: new Set(),
      expandedUnmanaged: new Set(),
      onToggleHost: () => {},
      onToggleUnmanaged: () => {},
      onSelectWorkspace: () => {},
      onAddWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
    }),
  );
  assert.match(htmlByHost, /data-sidebar-grouping="by-host"/);
  assert.doesNotMatch(htmlByHost, /data-workspace-host-badge="win"/);
  assert.doesNotMatch(htmlByHost, /data-workspace-host-badge="zgca"/);
  assert.match(htmlByHost, /data-workspace-host="win"/);
  assert.match(htmlByHost, /data-workspace-host="zgca"/);
  assert.match(htmlByHost, /data-workspace-verify="ws-zgca"/);
  assert.match(htmlByHost, /data-workspace-key="win::c:\/projects\/ai创作"/);
  assert.match(htmlByHost, /data-workspace-key="zgca::\/home\/gestalt\/AI创作"/);

  const htmlByProject = renderToStaticMarkup(
    createElement(PaseoHostTree, {
      hostNodes: nodes,
      sidebarGrouping: "by-project",
      selectedWorkspaceKey: null,
      collapsedHosts: new Set(),
      expandedUnmanaged: new Set(),
      onToggleHost: () => {},
      onToggleUnmanaged: () => {},
      onSelectWorkspace: () => {},
      onAddWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
    }),
  );
  assert.match(htmlByProject, /data-sidebar-grouping="by-project"/);
  assert.match(htmlByProject, /data-workspace-host-badge="win"/);
  assert.match(htmlByProject, /data-workspace-host-badge="zgca"/);
  assert.match(htmlByProject, /data-workspace-verify="ws-zgca"/);
  assert.match(htmlByProject, /class="paseo-workspace__host"[^>]*>win</);
  assert.match(htmlByProject, /class="paseo-workspace__host"[^>]*>zgca</);
  assert.match(htmlByProject, /data-workspace-key="win::c:\/projects\/ai创作"/);
  assert.match(htmlByProject, /data-workspace-key="zgca::\/home\/gestalt\/AI创作"/);
});

test("Issue #430 verification states are distinct and never leak raw scope errors", () => {
  const online = host("win", "win", {
    kind: "local",
    platform: "win32",
    caseSensitivity: "insensitive",
  });
  const offline = host("zgca", "zgca", { status: "offline" });
  const base = workspace("ws", "win", "C:\\Projects\\Repo");
  assert.equal(describeWorkspaceVerification(online, base).state, "unverified");
  assert.equal(
    describeWorkspaceVerification(online, base, { verifying: true }).state,
    "verifying",
  );
  assert.equal(
    describeWorkspaceVerification(online, {
      ...base,
      verification: mapping(base, "failed", {
        errorCode: "path_unverified",
        error: "workspace root has not been verified on this Host",
      }),
    }).state,
    "missing_path",
  );
  assert.equal(
    describeWorkspaceVerification(online, {
      ...base,
      verificationContext: {
        state: "verified_on_other_host",
        reasonCode: "verified_on_other_host",
        verifiedHostId: "zgca",
        verifiedHostName: "zgca",
        conflictingWorkspaceId: null,
      },
    }).state,
    "verified_on_other_host",
  );
  assert.equal(
    describeWorkspaceVerification(online, {
      ...base,
      verification: mapping(base, "verified", { hostId: "zgca" }),
    }).state,
    "mapping_conflict",
  );
  assert.equal(
    describeWorkspaceVerification(offline, base).state,
    "host_offline",
  );
  const verified = { ...base, verification: mapping(base) };
  assert.equal(describeWorkspaceVerification(online, verified).state, "verified");

  setLocale("zh-CN");
  const raw = new ApiError(
    409,
    "workspace root has not been verified on this Host",
    "path_unverified",
  );
  const localized = localizedWorkspaceError(raw, tNow);
  assert.doesNotMatch(localized, /workspace root has not been verified/);
  assert.match(localized, /尚未验证/);
  const opaque = localizedWorkspaceError(
    new Error("workspace root has not been verified on this Host"),
    tNow,
  );
  assert.doesNotMatch(opaque, /workspace root has not been verified/);
  assert.match(opaque, /尚未验证/);
  const autoLaunch = workspaceLaunchGate(online, base, { t: tNow });
  assert.equal(autoLaunch.blocked, false);
  assert.equal(autoLaunch.autoVerify, true);
  const blockedOffline = workspaceLaunchGate(offline, base, { t: tNow });
  assert.equal(blockedOffline.blocked, true);
  assert.doesNotMatch(blockedOffline.message ?? "", /workspace root has not been verified/);
  const blockedMissing = workspaceLaunchGate(
    online,
    {
      ...base,
      verification: mapping(base, "failed", {
        errorCode: "path_unverified",
        error: "workspace root has not been verified on this Host",
      }),
    },
    { t: tNow },
  );
  assert.equal(blockedMissing.blocked, true);
  assert.doesNotMatch(blockedMissing.message ?? "", /workspace root has not been verified/);
  setLocale("en-US");
});

test("Issue #430 ignore hides only the badge and keeps the read-only authority", () => {
  setLocale("zh-CN");
  const html = renderToStaticMarkup(
    createElement(WorkspaceDirectoryPreview, {
      workspaceId: "ws-ignored",
      hostId: "win",
      hostName: "win",
      cwd: "C:\\Projects\\Repo",
      autoLoad: false,
      verificationState: "unverified",
      warningIgnored: true,
      onToggleWarning: () => {},
    }),
  );
  assert.match(html, /data-workspace-authority="readonly"/);
  assert.match(html, /data-workspace-warning-ignored="true"/);
  assert.match(html, /提示已隐藏；路径仍未验证/);
  assert.match(html, /data-workspace-verify="ws-ignored"/);
  assert.match(html, /aria-pressed="true"/);
  assert.doesNotMatch(html, /chip--warn/);
  setLocale("en-US");
});

test("Issue #430 verify and refresh publish server truth for every workspace consumer", async () => {
  const serverWindow = new EventTarget();
  const previousWindow = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, "window", {
    value: serverWindow,
    configurable: true,
    writable: true,
  });
  const originalWorkspaces = api.workspaces;
  const originalVerify = api.verifyWorkspace;
  const changes: Array<{
    source: string;
    workspaceId: string | null;
    state?: string | null;
    generation?: number;
  }> = [];
  const unsubscribe = subscribeWorkspaceState((detail) => {
    changes.push({
      source: detail.source,
      workspaceId: detail.workspaceId,
      state: detail.workspaces?.[0]?.verification?.state ?? null,
      generation: detail.generation,
    });
  });
  try {
    const pending = workspace("ws-sync", "win", "C:\\Projects\\Repo");
    const verified = {
      ...pending,
      verification: mapping(pending),
      verificationContext: {
        state: "verified" as const,
        reasonCode: null,
        verifiedHostId: null,
        verifiedHostName: null,
        conflictingWorkspaceId: null,
      },
    };
    api.verifyWorkspace = async () => ({
      workspace: verified,
      verification: verified.verification!,
    });
    api.workspaces = async () => ({ workspaces: [verified] });
    await verifyWorkspaceAndRefresh(pending.id);
    assert.deepEqual(changes.at(-1), {
      source: "verify",
      workspaceId: pending.id,
      state: "verified",
      generation: 1,
    });

    const failed = {
      ...pending,
      verification: mapping(pending, "failed"),
      verificationContext: {
        state: "missing_path" as const,
        reasonCode: "path_unverified",
        verifiedHostId: null,
        verifiedHostName: null,
        conflictingWorkspaceId: null,
      },
    };
    api.verifyWorkspace = async () => {
      throw new ApiError(
        409,
        "workspace root has not been verified on this Host",
        "path_unverified",
      );
    };
    api.workspaces = async () => ({ workspaces: [failed] });
    await assert.rejects(() => verifyWorkspaceAndRefresh(pending.id), ApiError);
    assert.deepEqual(changes.at(-1), {
      source: "verify_failed",
      workspaceId: pending.id,
      state: "failed",
      generation: 2,
    });

    api.workspaces = async () => ({ workspaces: [verified] });
    const refreshed = await refreshWorkspaceState(pending.id);
    assert.equal(refreshed.workspaces[0]?.verification?.state, "verified");
    assert.equal(refreshed.published, true);
    assert.equal(changes.at(-1)?.source, "refresh");
    assert.ok(
      changes.every(
        (entry, index) => index === 0 || entry.generation! > changes[index - 1]!.generation!,
      ),
    );
  } finally {
    unsubscribe();
    api.workspaces = originalWorkspaces;
    api.verifyWorkspace = originalVerify;
    Object.defineProperty(globalThis, "window", {
      value: previousWindow,
      configurable: true,
      writable: true,
    });
  }
});

test("Issue #440 a late refresh cannot overwrite a newer verification snapshot", async () => {
  const serverWindow = new EventTarget();
  const previousWindow = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, "window", {
    value: serverWindow,
    configurable: true,
    writable: true,
  });
  const originalWorkspaces = api.workspaces;
  const originalVerify = api.verifyWorkspace;
  const published: Array<{ source: string; cwd: string | null; generation: number }> = [];
  const unsubscribe = subscribeWorkspaceState((detail) => {
    published.push({
      source: detail.source,
      cwd: detail.workspaces?.[0]?.cwd ?? detail.workspace?.cwd ?? null,
      generation: detail.generation,
    });
  });
  try {
    const stale = workspace("ws-race", "win", "\\\\stale\\snapshot");
    const fresh = {
      ...workspace("ws-race", "win", "\\\\fresh\\snapshot"),
      verification: mapping(workspace("ws-race", "win", "\\\\fresh\\snapshot")),
    };
    let releaseOldRefresh!: (value: { workspaces: Workspace[] }) => void;
    api.workspaces = () =>
      new Promise((resolve) => {
        releaseOldRefresh = resolve;
      });
    const oldRefresh = refreshWorkspaceState(stale.id);

    api.verifyWorkspace = async () => ({
      workspace: fresh,
      verification: fresh.verification,
    });
    api.workspaces = async () => ({ workspaces: [fresh] });
    const newerVerification = await verifyWorkspaceAndRefresh(fresh.id);
    assert.equal(newerVerification.published, true);

    releaseOldRefresh({ workspaces: [stale] });
    const staleResult = await oldRefresh;
    assert.equal(staleResult.published, false);
    assert.equal(staleResult.workspaces[0]?.cwd, "\\\\stale\\snapshot");
    assert.equal(published.at(-1)?.source, "verify");
    assert.equal(published.at(-1)?.cwd, "\\\\fresh\\snapshot");
    assert.equal(published.length, 1);
  } finally {
    unsubscribe();
    api.workspaces = originalWorkspaces;
    api.verifyWorkspace = originalVerify;
    Object.defineProperty(globalThis, "window", {
      value: previousWindow,
      configurable: true,
      writable: true,
    });
  }
});

test("Issue #440 a late verify cannot overwrite a newer refresh snapshot", async () => {
  const serverWindow = new EventTarget();
  const previousWindow = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, "window", {
    value: serverWindow,
    configurable: true,
    writable: true,
  });
  const originalWorkspaces = api.workspaces;
  const originalVerify = api.verifyWorkspace;
  const published: string[] = [];
  const unsubscribe = subscribeWorkspaceState((detail) => {
    if (detail.workspaces?.[0]) published.push(detail.workspaces[0].cwd);
  });
  try {
    const stale = workspace("ws-race", "win", "\\\\stale\\verify");
    const fresh = {
      ...workspace("ws-race", "win", "\\\\fresh\\refresh"),
      verification: mapping(workspace("ws-race", "win", "\\\\fresh\\refresh")),
    };
    let releaseVerify!: (value: {
      workspace: Workspace;
      verification: PathMapping;
    }) => void;
    api.verifyWorkspace = () =>
      new Promise((resolve) => {
        releaseVerify = resolve;
      });
    const oldVerification = verifyWorkspaceAndRefresh(stale.id);

    api.workspaces = async () => ({ workspaces: [fresh] });
    const newerRefresh = await refreshWorkspaceState(fresh.id);
    assert.equal(newerRefresh.published, true);

    api.workspaces = async () => ({ workspaces: [stale] });
    releaseVerify({ workspace: stale, verification: mapping(stale, "failed") });
    const staleVerification = await oldVerification;
    assert.equal(staleVerification.published, false);
    assert.equal(staleVerification.workspaces?.[0]?.cwd, "\\\\stale\\verify");
    assert.deepEqual(published, ["\\\\fresh\\refresh"]);
  } finally {
    unsubscribe();
    api.workspaces = originalWorkspaces;
    api.verifyWorkspace = originalVerify;
    Object.defineProperty(globalThis, "window", {
      value: previousWindow,
      configurable: true,
      writable: true,
    });
  }
});

test("Issue #440 auth epoch prevents user-A state from broadcasting after user-B login", async () => {
  const serverWindow = new EventTarget();
  const previousWindow = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, "window", {
    value: serverWindow,
    configurable: true,
    writable: true,
  });
  const originalWorkspaces = api.workspaces;
  const published: Array<{
    source: string;
    cwd: string | null;
  }> = [];
  const unsubscribe = subscribeWorkspaceState((detail) => {
    published.push({
      source: detail.source,
      cwd: detail.workspaces?.[0]?.cwd ?? detail.workspace?.cwd ?? null,
    });
  });
  try {
    setWorkspaceStateAuthUser("user-a");
    const userA = workspace("ws-a", "win", "\\\\private\\user-a", null);
    const userB = workspace("ws-b", "win", "\\\\private\\user-b", null);
    const releaseA: Array<(value: { workspaces: Workspace[] }) => void> = [];
    api.workspaces = () =>
      new Promise((resolve) => {
        releaseA.push(resolve);
      });
    const pendingA = refreshWorkspaceState();
    const passiveA = loadWorkspaceSnapshot();

    setWorkspaceStateAuthUser(null);
    setWorkspaceStateAuthUser("user-b");
    assert.ok(
      published.some(
        (entry) => entry.source === "auth_reset" && entry.cwd === null,
      ),
    );
    published.length = 0;
    api.workspaces = async () => ({ workspaces: [userB] });
    const userBResult = await refreshWorkspaceState();
    assert.equal(userBResult.published, true);

    for (const resolve of releaseA) resolve({ workspaces: [userA] });
    const staleA = await pendingA;
    const passive = await passiveA;
    assert.equal(staleA.published, false);
    assert.ok(userBResult.authEpoch > staleA.authEpoch);
    assert.equal(passive.generation, staleA.generation + 1);
    assert.equal(passive.authCurrent, false);
    assert.equal(passive.current, false);
    assert.deepEqual(passive.workspaces, []);
    assert.deepEqual(
      published.filter((entry) => entry.source !== "auth_reset"),
      [{ source: "refresh", cwd: "\\\\private\\user-b" }],
    );
    assert.equal(
      published.some((entry) => entry.cwd === "\\\\private\\user-a"),
      false,
    );
  } finally {
    unsubscribe();
    api.workspaces = originalWorkspaces;
    setWorkspaceStateAuthUser(null);
    Object.defineProperty(globalThis, "window", {
      value: previousWindow,
      configurable: true,
      writable: true,
    });
  }
});
