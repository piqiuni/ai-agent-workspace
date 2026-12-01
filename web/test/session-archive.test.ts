import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";

import type { SessionSummary } from "../src/lib/api";
import {
  archiveAncestors,
  archiveOriginUnresolved,
  forkOriginLabel,
  sessionFitsArchiveView,
  unarchiveBlockedReason,
} from "../src/lib/sessionArchive";

Object.assign(globalThis, { React });
const { archiveToggleBlockedReason } = await import("../src/views/ConsoleView");

function session(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "thread-child",
    title: "Child",
    cwd: null,
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: null,
    createdAt: null,
    status: "idle",
    model: null,
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: "unknown",
    ...overrides,
  };
}

test("an individually archived session can be restored on its own", () => {
  const own = session({ archived: true, archivedBy: [] });
  assert.deepEqual(archiveAncestors(own), []);
  assert.equal(unarchiveBlockedReason(own), null);
});

test("a session archived through a parent fails closed with an actionable reason", () => {
  const inherited = session({
    archived: true,
    archivedBy: [
      {
        identityKey: 'conversation:v1:["codex","default","host-a","thread-parent"]',
        providerId: "codex",
        hostId: "host-a",
        nativeId: "thread-parent",
      },
    ],
  });
  assert.equal(archiveAncestors(inherited).length, 1);
  assert.match(
    unarchiveBlockedReason(inherited) ?? "",
    /Restore that ancestor/,
  );
});

test("active sessions and archived flags stay independent of provenance", () => {
  const active = session({
    archived: false,
    archivedBy: [
      {
        identityKey: 'conversation:v1:["codex","default","host-a","thread-parent"]',
        providerId: "codex",
        hostId: "host-a",
        nativeId: "thread-parent",
      },
    ],
  });
  // A stale provenance entry must not block an unarchive of an active row.
  assert.equal(unarchiveBlockedReason(active), null);
  assert.equal(archiveAncestors(session()).length, 0);
});

test("an unreadable archive link fails closed instead of claiming no ancestor", () => {
  const corrupt = session({ archived: true, archivedBy: [], archivedByUnresolved: true });
  assert.equal(archiveOriginUnresolved(corrupt), true);
  assert.match(
    unarchiveBlockedReason(corrupt) ?? "",
    /could not be identified/,
  );
  assert.equal(
    unarchiveBlockedReason(session({ archived: true, archivedByUnresolved: false })),
    null,
  );
});

test("a toggle moves restored rows back out of the Archived view", () => {
  assert.equal(sessionFitsArchiveView(session({ archived: true }), true), true);
  assert.equal(sessionFitsArchiveView(session({ archived: false }), true), false);
  // Restored rows belong to Active only; this is what removed them from the
  // Archived list after a successful PATCH instead of leaving a stale row.
  assert.equal(sessionFitsArchiveView(session({ archived: false }), false), true);
  assert.equal(sessionFitsArchiveView(session({ archived: true }), false), false);
  // Older index rows may omit the flag; only an explicit true is archived.
  assert.equal(sessionFitsArchiveView(session(), false), true);
  assert.equal(sessionFitsArchiveView(session(), true), false);
});

test("the Console archive handler blocks inherited and unresolved PATCHes", () => {
  const inherited = session({
    archived: true,
    archivedBy: [
      {
        identityKey: 'conversation:v1:["codex","default","host-a","thread-parent"]',
        providerId: "codex",
        hostId: "host-a",
        nativeId: "thread-parent",
      },
    ],
  });
  assert.match(
    archiveToggleBlockedReason(inherited, false) ?? "",
    /Restore that ancestor/,
  );
  assert.equal(archiveToggleBlockedReason(inherited, true), null);

  const unresolved = session({
    archived: true,
    archivedBy: [],
    archivedByUnresolved: true,
  });
  assert.match(
    archiveToggleBlockedReason(unresolved, false) ?? "",
    /could not be identified/,
  );
  assert.equal(archiveToggleBlockedReason(session(), false), null);
});


test("fork labels only appear for ready forks with a usable source", () => {
  assert.equal(forkOriginLabel(session()), null);
  assert.equal(
    forkOriginLabel(
      session({
        forkOrigin: {
          id: "fork-1",
          sourceConversationId: 'conversation:v1:["codex","default","host-a","thread-parent"]',
          sourceProviderId: "codex",
          sourceHostId: "host-a",
          sourceNativeId: "thread-parent",
          sourceTitle: "Parent task",
          kind: "context",
          state: "creating",
        },
      }),
    ),
    null,
  );
  assert.equal(
    forkOriginLabel(
      session({
        forkOrigin: {
          id: "fork-2",
          sourceConversationId: 'conversation:v1:["codex","default","host-a","thread-parent"]',
          sourceProviderId: "codex",
          sourceHostId: "host-a",
          sourceNativeId: "thread-parent",
          sourceTitle: "Parent task",
          kind: "native",
          state: "ready",
        },
      }),
    ),
    "Fork of Parent task",
  );
});
