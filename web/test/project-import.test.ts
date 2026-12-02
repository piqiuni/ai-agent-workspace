import assert from "node:assert/strict";
import test from "node:test";
import {
  defaultImportSelection,
  deriveProjectImportCandidates,
  importCandidateStateLabel,
  isSelectableImportCandidate,
  summarizeImportSelection,
} from "../src/lib/projectImport.js";
import { translate } from "../src/i18n/store";
import type { Translator } from "../src/i18n/store";
import type { Locale } from "../src/i18n/types";

const tFor = (locale: Locale): Translator["t"] =>
  (key, vars) => translate(locale, key, vars);
const tEn = tFor("en-US");
const tZh = tFor("zh-CN");

const host = (
  id: string,
  status: "online" | "offline" = "online",
) => ({
  id,
  name: id,
  kind: "ssh" as const,
  status,
  lastSeenAt: null,
  error: null,
  serverVersion: null,
});

const session = (id: string, cwd: string | null, nativeProjectId: string | null = null) => ({
  id,
  title: id,
  cwd,
  nativeProjectId,
  projectId: nativeProjectId,
  source: null,
  updatedAt: 1,
  createdAt: 1,
  status: "idle" as const,
  model: null,
  reasoningEffort: null,
  preview: null,
  liveOwner: null,
  ownership: "unknown" as const,
});

const workspace = (
  id: string,
  hostId: string,
  cwd: string,
  projectId: string | null,
) => ({
  id,
  projectId,
  hostId,
  cwd,
  branch: null,
  kind: "checkout" as const,
  parentWorkspaceId: null,
});

test("project import candidates dedupe native roots, skip covered sessions, and mark mapping states", () => {
  const hostA = host("host-a", "offline");
  const result = deriveProjectImportCandidates({
    hosts: [hostA],
    projectsByHost: new Map([
      [
        hostA.id,
        [
          { id: "native-app", name: "App", roots: ["/work/app"] },
          { id: "native-split", name: "Split", roots: ["/work/split/a", "/work/split/b"] },
          { id: "native-imported", name: "Imported", roots: ["/work/imported"] },
        ],
      ],
    ]),
    sessionsByHost: new Map([
      [
        hostA.id,
        [
          session("inside-app", "/work/app/packages/web"),
          session("outside", "/work/other"),
          session("root", "/"),
        ],
      ],
    ]),
    logicalProjects: [
      {
        id: "logical-app",
        name: "Logical App",
        workspaces: [
          workspace("ws-imported", hostA.id, "/work/imported", "logical-app"),
          workspace("ws-split", hostA.id, "/work/split/a", "logical-app"),
        ],
      },
    ],
    workspaces: [
      workspace("ws-imported", hostA.id, "/work/imported", "logical-app"),
      workspace("ws-split", hostA.id, "/work/split/a", "logical-app"),
      workspace("ws-unassigned", hostA.id, "/srv/unassigned", null),
    ],
  });

  assert.equal(result.groups.length, 1);
  const candidates = result.groups[0]!.candidates;
  assert.deepEqual(
    candidates.map((candidate) => candidate.cwd).sort(),
    [
      "/srv/unassigned",
      "/work/app",
      "/work/imported",
      "/work/other",
      "/work/split/a",
      "/work/split/b",
    ],
  );
  assert.equal(
    candidates.filter((candidate) => candidate.cwd === "/work/app/packages/web").length,
    0,
    "a session under a native root is not a second project candidate",
  );
  assert.equal(
    candidates.find((candidate) => candidate.cwd === "/work/app")?.state,
    "new",
  );
  assert.equal(
    candidates.find((candidate) => candidate.cwd === "/srv/unassigned")?.state,
    "registered-unassigned",
  );
  assert.equal(
    candidates.find((candidate) => candidate.cwd === "/work/imported")?.state,
    "imported",
  );
  assert.equal(
    candidates.find((candidate) => candidate.cwd === "/work/split/b")?.state,
    "partially-imported",
  );
  assert.equal(
    candidates.find((candidate) => candidate.cwd === "/work/split/a")?.state,
    "imported",
  );
  assert.equal(result.excluded[0]?.cwd, "/");
  assert.match(result.groups[0]!.warnings.join(" "), /offline/);
  assert.equal(
    candidates.find((candidate) => candidate.cwd === "/work/app")?.sessionCount,
    1,
  );
});

test("project import selection only includes selectable rows and separates new from reused", () => {
  const hostA = host("host-a");
  const result = deriveProjectImportCandidates({
    hosts: [hostA],
    projectsByHost: new Map([
      [hostA.id, [
        { id: "native-new", name: "New path", roots: ["/work/new"] },
        { id: "native-old", name: "Old path", roots: ["/work/old"] },
      ]],
    ]),
    sessionsByHost: new Map([[hostA.id, []]]),
    logicalProjects: [
      {
        id: "logical-old",
        name: "Old",
        workspaces: [workspace("ws-old", hostA.id, "/work/old", "logical-old")],
      },
    ],
    workspaces: [
      workspace("ws-old", hostA.id, "/work/old", "logical-old"),
      workspace("ws-unassigned", hostA.id, "/work/reuse", null),
    ],
  });
  const candidates = result.groups[0]!.candidates;
  const selected = defaultImportSelection(result.groups);
  const summary = summarizeImportSelection(result.groups, selected);

  assert.equal(summary.total, 2);
  assert.equal(summary.createCount, 1);
  assert.equal(summary.reuseCount, 1);
  assert.deepEqual(
    summary.workspaces.map((entry) => entry.cwd).sort(),
    ["/work/new", "/work/reuse"],
  );
  assert.equal(
    candidates.find((candidate) => candidate.cwd === "/work/old") &&
      isSelectableImportCandidate(
        candidates.find((candidate) => candidate.cwd === "/work/old")!,
      ),
    false,
  );
  assert.equal(importCandidateStateLabel("partially-imported"), "Partial");
});

test("broad Host homes stay excluded even without a verified mapping", () => {
  const hostA = host("host-a");
  const result = deriveProjectImportCandidates({
    hosts: [hostA],
    projectsByHost: new Map([[hostA.id, []]]),
    sessionsByHost: new Map([[hostA.id, [session("home", "/home/tester")]]]),
    logicalProjects: [],
    workspaces: [],
  });
  assert.deepEqual(result.groups[0]!.candidates, []);
  assert.equal(result.excluded[0]?.reason, "broad-root");
});

test("project import warnings and candidate labels localize in both catalogs", () => {
  const hostA = host("host-a", "offline");
  const input = {
    hosts: [hostA],
    projectsByHost: new Map([[hostA.id, []]]),
    sessionsByHost: new Map([[hostA.id, [session("home", "/home/tester")]]]),
    logicalProjects: [],
    workspaces: [],
    errorsByHost: new Map([[hostA.id, "raw gateway error"]]),
  };
  assert.deepEqual(deriveProjectImportCandidates(input, tEn).groups[0]!.warnings, [
    "raw gateway error",
    "host-a is offline; showing only metadata already cached by the Hub.",
    "1 filesystem root excluded.",
  ]);
  assert.deepEqual(deriveProjectImportCandidates(input, tZh).groups[0]!.warnings, [
    "raw gateway error",
    "host-a 当前为 offline；仅显示 Hub 已缓存的元数据。",
    "已排除 1 个文件系统根目录。",
  ]);

  assert.equal(importCandidateStateLabel("new", tEn), "New");
  assert.equal(importCandidateStateLabel("registered-unassigned", tZh), "已注册");
  assert.equal(importCandidateStateLabel("partially-imported", tZh), "部分导入");
  assert.equal(importCandidateStateLabel("imported", tEn), "Imported");
});
