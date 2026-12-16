import assert from "node:assert/strict";
import test from "node:test";

import type { Host, PendingRequest } from "../src/lib/api";
import {
  approvalInboxEmptyMessage,
  approvalInboxItem,
  approvalInboxKind,
  buildApprovalInbox,
  scanApprovalRequests,
} from "../src/lib/approvalInbox";
import {
  buildSessionActivity,
  sessionActivityEmptyMessage,
} from "../src/lib/sessionActivity";
import { translate } from "../src/i18n/store";
import type { Translator } from "../src/i18n/store";
import type { Locale } from "../src/i18n/types";

const tFor = (locale: Locale): Translator["t"] =>
  (key, vars) => translate(locale, key, vars);
const tEn = tFor("en-US");
const tZh = tFor("zh-CN");

function host(overrides: Partial<Host> = {}): Host {
  return {
    id: "host-a",
    name: "Build box",
    kind: "ssh",
    status: "online",
    lastSeenAt: null,
    error: null,
    serverVersion: null,
    ...overrides,
  };
}

test("only command and file-change approvals are actionable", () => {
  assert.equal(approvalInboxKind("item/commandExecution/requestApproval"), "command");
  assert.equal(approvalInboxKind("item/fileChange/requestApproval"), "file-change");
  assert.equal(approvalInboxKind("session/request_permission"), "command");
  assert.equal(approvalInboxKind("item/userInput/request"), null);
  assert.equal(approvalInboxKind("serverRequest/elicitation"), null);
});

test("a request without a thread ID is not offered for navigation", () => {
  const item = approvalInboxItem(host(), {
    id: 7,
    method: "item/commandExecution/requestApproval",
    params: { turnId: "turn-1", itemId: "item-1" },
  });
  assert.equal(item, null);

  const nonApproval = approvalInboxItem(host(), {
    id: 8,
    method: "serverRequest/elicitation",
    params: { threadId: "thread-1" },
  });
  assert.equal(nonApproval, null);
});

test("pending approvals carry navigation and provenance fields", () => {
  const item = approvalInboxItem(host(), {
    id: 12,
    method: "item/fileChange/requestApproval",
    at: 1_700_000_000_000,
    params: {
      threadId: "thread-9",
      reason: "Touch the deploy script",
      turnId: "turn-4",
      itemId: "item-2",
    },
  });
  assert.deepEqual(item, {
    key: "host-a:12",
    hostId: "host-a",
    hostName: "Build box",
    hostStatus: "online",
    requestId: "12",
    method: "item/fileChange/requestApproval",
    kind: "file-change",
    threadId: "thread-9",
    summary: "Touch the deploy script",
    turnId: "turn-4",
    itemId: "item-2",
    requestedAt: 1_700_000_000_000,
  });
});

test("disabled Hosts are never scanned and scan failures stay visible", () => {
  const inbox = buildApprovalInbox([
    { host: host({ id: "host-off", enabled: false }), requests: [] },
    {
      host: host({ id: "host-a", name: "Build box" }),
      requests: [
        {
          id: "r-1",
          method: "item/commandExecution/requestApproval",
          params: { threadId: "thread-1" },
        },
        { id: "r-2", method: "serverRequest/elicitation", params: { threadId: "thread-1" } },
      ],
    },
    {
      host: host({ id: "host-b", name: "Remote lab", status: "offline" }),
      requests: [],
      error: "Gateway is offline",
    },
  ]);

  assert.equal(inbox.scannedHosts, 1);
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.otherRequests, 1);
  assert.deepEqual(inbox.otherItems.map((item) => [item.category, item.threadId]), [
    ["other", "thread-1"],
  ]);
  assert.equal(inbox.items[0].requestId, "r-1");
  assert.deepEqual(inbox.problems, [
    {
      hostId: "host-b",
      hostName: "Remote lab",
      hostStatus: "offline",
      message: "Gateway is offline",
    },
  ]);
});

test("unknown and offline Hosts are not reported as successfully empty", () => {
  const inbox = buildApprovalInbox([
    { host: host({ id: "host-unknown", name: "Unknown", status: "unknown" }), requests: [] },
    { host: host({ id: "host-offline", name: "Offline", status: "offline" }), requests: [] },
    { host: host({ id: "host-auth", name: "Auth required", status: "auth-required" }), requests: [] },
    {
      host: host({
        id: "host-key",
        name: "Changed key",
        status: "auth-required",
        errorKind: "host-key",
      }),
      requests: [],
    },
  ]);

  assert.equal(inbox.scannedHosts, 0);
  assert.deepEqual(
    inbox.problems.map((problem) => problem.message),
    [
      "Host requires authentication; approval status is unknown.",
      "SSH host key verification failed; verify the host key. Approval status is unknown.",
      "Host is offline; approval status is unknown.",
      "Host has not been observed online; approval status is unknown.",
    ],
  );
});

test("newest approvals sort first without merging Hosts", () => {
  const inbox = buildApprovalInbox([
    {
      host: host({ id: "host-a", name: "Alpha" }),
      requests: [
        {
          id: 1,
          method: "item/fileChange/requestApproval",
          at: 1,
          params: { threadId: "thread-a-1" },
        },
        {
          id: 2,
          method: "item/commandExecution/requestApproval",
          at: 3,
          params: { threadId: "thread-a-2" },
        },
      ],
    },
    {
      host: host({ id: "host-b", name: "Beta" }),
      requests: [
        {
          id: 2,
          method: "item/commandExecution/requestApproval",
          at: 2,
          params: { threadId: "thread-b-2" },
        },
      ],
    },
  ]);

  assert.deepEqual(inbox.items.map((item) => item.key), [
    "host-a:2",
    "host-b:2",
    "host-a:1",
  ]);
  assert.equal(new Set(inbox.items.map((item) => item.key)).size, 3);
  assert.equal(inbox.otherRequests, 0);
});

test("only a live online snapshot is a successful scan", () => {
  const request: PendingRequest = {
    id: "r-live",
    method: "item/commandExecution/requestApproval",
    params: { threadId: "thread-live" },
  };
  const scan = scanApprovalRequests(host(), {
    requests: [request],
    connected: true,
    hostStatus: "online",
  });

  assert.equal(scan.host.status, "online");
  assert.deepEqual(scan.requests, [request]);
  assert.equal(scan.error, null);
  const inbox = buildApprovalInbox([scan]);
  assert.equal(inbox.scannedHosts, 1);
  assert.equal(inbox.items[0].requestId, "r-live");
});

test("a disconnected online Host becomes unknown and drops stale approvals", () => {
  const stale: PendingRequest = {
    id: "r-stale",
    method: "item/fileChange/requestApproval",
    params: { threadId: "thread-stale" },
  };
  const scan = scanApprovalRequests(host(), {
    requests: [stale],
    connected: false,
    hostStatus: "online",
  });

  assert.equal(scan.host.status, "unknown");
  assert.deepEqual(scan.requests, []);
  assert.match(String(scan.error), /connection is not observed/);
  const inbox = buildApprovalInbox([scan]);
  assert.equal(inbox.scannedHosts, 0);
  assert.equal(inbox.items.length, 0);
  assert.equal(inbox.problems[0].hostStatus, "unknown");
  assert.match(inbox.problems[0].message, /connection is not observed/);
});

test("other pending requests render as read-only rows with inventory categories", () => {
  const scan = scanApprovalRequests(host(), {
    requests: [
      {
        id: "other-input",
        method: "item/tool/requestUserInput",
        at: 2_000,
        params: { threadId: "thread-input" },
      },
      {
        id: "unrouted-approval",
        method: "item/permissions/requestApproval",
        at: 3_000,
        params: {},
      },
    ],
    connected: true,
    hostStatus: "online",
    inventory: {
      total: 2,
      byCategory: {
        approval: 1,
        "user-input": 1,
        elicitation: 0,
        tool: 0,
        auth: 0,
        attestation: 0,
        other: 0,
      },
      byMethod: {
        "item/tool/requestUserInput": 1,
        "item/permissions/requestApproval": 1,
      },
      items: [
        {
          id: "other-input",
          method: "item/tool/requestUserInput",
          category: "user-input",
          threadId: "thread-input",
          at: 2_000,
        },
        {
          id: "unrouted-approval",
          method: "item/permissions/requestApproval",
          category: "approval",
          threadId: null,
          at: 3_000,
        },
      ],
    },
  });
  const inbox = buildApprovalInbox([scan]);

  assert.equal(inbox.items.length, 0);
  assert.equal(inbox.otherRequests, 2);
  assert.deepEqual(inbox.otherItems.map((item) => ({
    requestId: item.requestId,
    category: item.category,
    method: item.method,
    threadId: item.threadId,
    requestedAt: item.requestedAt,
  })), [
    {
      requestId: "unrouted-approval",
      category: "approval",
      method: "item/permissions/requestApproval",
      threadId: null,
      requestedAt: 3_000,
    },
    {
      requestId: "other-input",
      category: "user-input",
      method: "item/tool/requestUserInput",
      threadId: "thread-input",
      requestedAt: 2_000,
    },
  ]);
  assert.equal(approvalInboxEmptyMessage(inbox, false), "No supported approvals to list");
});

test("a connected non-online snapshot never carries requests forward", () => {
  const stale: PendingRequest = {
    id: "r-stale",
    method: "item/commandExecution/requestApproval",
    params: { threadId: "thread-stale" },
  };
  for (const hostStatus of ["offline", "auth-required", "unknown"] as const) {
    const scan = scanApprovalRequests(host(), {
      requests: [stale],
      connected: true,
      hostStatus,
    });
    assert.equal(scan.host.status, hostStatus);
    assert.deepEqual(scan.requests, []);
    assert.equal(scan.error, null);
    const inbox = buildApprovalInbox([scan]);
    assert.equal(inbox.scannedHosts, 0);
    assert.equal(inbox.items.length, 0);
    assert.equal(inbox.problems.length, 1);
  }
});

test("an empty inbox after a failed Host read is unavailable, not checking", () => {
  assert.equal(approvalInboxEmptyMessage(null, true), "Approval status is unavailable");
  assert.equal(approvalInboxEmptyMessage(null, false), "Checking hosts");
  assert.equal(
    approvalInboxEmptyMessage(
      { items: [], problems: [], scannedHosts: 0, otherRequests: 0 },
      false,
    ),
    "No enabled Hosts to check",
  );
});

test("localized approval helpers cover empty states, scan failures and Host warnings", () => {
  const disconnected = scanApprovalRequests(
    host(),
    { requests: [], connected: false, hostStatus: "online" },
    tZh,
  );
  assert.equal(disconnected.error, "尚未观测到 Host 连接；审批状态未知。");

  const inbox = buildApprovalInbox(
    [{ host: host({ name: "Remote lab", status: "offline" }), requests: [] }],
    tZh,
  );
  assert.equal(inbox.problems[0]?.message, "Host 离线；审批状态未知，不能视为没有请求。");
  assert.equal(approvalInboxEmptyMessage(inbox, false, tZh), "审批状态不可用；没有改动请求，请刷新后重试。");
  assert.equal(
    approvalInboxEmptyMessage(
      { items: [], problems: [], scannedHosts: 0, otherRequests: 0 },
      false,
      tEn,
    ),
    "No enabled Hosts to check for pending requests. This view cannot show messages or tasks.",
  );
  assert.equal(
    approvalInboxEmptyMessage(null, true, tZh),
    "审批状态不可用；没有改动请求，请刷新后重试。",
  );
  assert.equal(
    approvalInboxEmptyMessage(null, false, tZh),
    "正在检查各 Host 的待处理请求；这里不是消息列表。",
  );
});

test("turn activity keeps the exact running count while bounding visible rows", () => {
  const activity = buildSessionActivity({
    running: [
      {
        id: "a",
        hostId: "host-a",
        hostName: "Build box",
        hostKind: "ssh",
        threadId: "thread-1",
        threadTitle: "Long task",
        turnId: "turn-1",
        status: "running",
        startedAt: 10,
        endedAt: null,
        at: 10,
      },
      {
        id: "b",
        hostId: "host-b",
        hostName: "Lab",
        hostKind: "ws",
        threadId: "thread-2",
        threadTitle: null,
        turnId: "turn-2",
        status: "running",
        startedAt: 20,
        endedAt: null,
        at: 20,
      },
    ],
    runningCount: 250,
    completions: [
      {
        id: "c",
        hostId: "host-a",
        hostName: "Build box",
        hostKind: "ssh",
        threadId: "thread-1",
        threadTitle: "Long task",
        turnId: "turn-0",
        status: "completed",
        startedAt: 1,
        endedAt: 9,
        at: 9,
      },
    ],
    generatedAt: 30,
  });

  assert.equal(activity.runningCount, 250);
  assert.deepEqual(activity.running.map((item) => item.turnId), ["turn-2", "turn-1"]);
  assert.equal(activity.running[0].threadTitle, "Session thread-2");
  assert.deepEqual(activity.completions.map((item) => item.turnId), ["turn-0"]);
  assert.equal(
    sessionActivityEmptyMessage(
      buildSessionActivity({
        running: [],
        runningCount: 0,
        completions: [],
        generatedAt: 30,
      }),
      false,
    ),
    "No running turns or recorded completions",
  );
  assert.equal(sessionActivityEmptyMessage(null, true), "Turn activity is unavailable");
});

test("localized turn activity covers session fallback titles and empty states", () => {
  const activity = buildSessionActivity(
    {
      running: [
        {
          id: "a",
          hostId: "host-a",
          hostName: "Build box",
          hostKind: "ssh",
          threadId: "thread-2",
          threadTitle: null,
          turnId: "turn-2",
          status: "running",
          startedAt: 20,
          endedAt: null,
          at: 20,
        },
      ],
      runningCount: 1,
      completions: [],
      generatedAt: 30,
    },
    tZh,
  );
  assert.equal(activity.running[0]?.threadTitle, "会话 thread-2");
  assert.equal(sessionActivityEmptyMessage(null, true, tZh), "回合活动不可用");
  assert.equal(sessionActivityEmptyMessage(null, false, tZh), "正在检查回合活动");
  assert.equal(
    sessionActivityEmptyMessage(activity, false, tZh),
    "没有观测到回合活动",
  );
  const empty = buildSessionActivity(
    { running: [], runningCount: 0, completions: [], generatedAt: 30 },
    tEn,
  );
  assert.equal(
    sessionActivityEmptyMessage(empty, false, tEn),
    "No running turns or recorded completions",
  );
});
