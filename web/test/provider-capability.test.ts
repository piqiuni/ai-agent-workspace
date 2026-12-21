import assert from "node:assert/strict";
import test from "node:test";

import type {
  CapabilitySupport,
  PathMapping,
  ProviderCapabilityDescriptor,
  Workspace,
} from "../src/lib/api";
import {
  claudeDetailFor,
  claudeSetupFor,
  claudeTerminalReadiness,
} from "../src/lib/claudeTerminalReadiness";
import {
  availabilityLabel,
  capabilityBoundToHost,
  capabilityLabel,
  capabilityStatusRow,
  capabilitySupport,
  capabilityTone,
  claudeComposerState,
  composerCapabilityRows,
  composerInterruptAllowed,
  composerMentionMode,
  composerSendBlockReason,
  composerSendAllowed,
  nativeInputChannel,
  nativeInputLabel,
  nativeSlashBlockReason,
  nativeSlashMode,
  sshCodexTerminalNotice,
} from "../src/lib/providerCapability";

function descriptor(
  overrides: Partial<Record<string, CapabilitySupport>>,
): ProviderCapabilityDescriptor {
  return {
    provider: "codex",
    availability: "available",
    version: null,
    capabilities: {
      discover: "unsupported",
      read: "unsupported",
      stream: "unsupported",
      send: "unsupported",
      interrupt: "unsupported",
      imageInput: "unsupported",
      approval: "unsupported",
      fork: "unsupported",
      slash: "unsupported",
      mention: "unsupported",
      terminal: "unsupported",
      ...overrides,
    },
    probe: null,
  };
}

test("capability labels and tones stay explicit", () => {
  assert.equal(capabilityLabel("supported"), "Supported");
  assert.equal(capabilityLabel("unsupported"), "Not supported");
  assert.equal(capabilityLabel("unknown"), "Unknown");
  assert.equal(capabilityTone("supported"), "ok");
  assert.equal(capabilityTone("unsupported"), "warn");
  assert.equal(capabilityTone("unknown"), "muted");
  assert.equal(availabilityLabel("available"), "Available");
  assert.equal(availabilityLabel("missing"), "Not installed");
  assert.equal(availabilityLabel("unsupported"), "Not supported");
  assert.equal(availabilityLabel("unknown"), "Unknown");
});

test("missing descriptors report unknown instead of inferred support", () => {
  assert.equal(capabilitySupport(null, "slash"), "unknown");
  assert.equal(capabilitySupport(undefined, "mention"), "unknown");
  assert.equal(capabilityStatusRow(null, "send").label, "Unknown");
  assert.deepEqual(composerCapabilityRows(null), []);
  assert.deepEqual(composerCapabilityRows(undefined), []);
});

test("composer chips surface every non-supported capability", () => {
  const codex = descriptor({
    send: "supported",
    interrupt: "supported",
    slash: "unsupported",
    mention: "unsupported",
  });
  assert.deepEqual(
    composerCapabilityRows(codex).map((row) => [row.capability, row.name, row.label]),
    [
      ["slash", "Composer /", "Not supported"],
      ["mention", "Composer @", "Not supported"],
    ],
  );

  const agy = descriptor({
    send: "supported",
    interrupt: "supported",
    slash: "unknown",
    mention: "unknown",
  });
  const agyRows = composerCapabilityRows(agy);
  assert.deepEqual(agyRows.map((row) => [row.capability, row.tone]), [
    ["slash", "muted"],
    ["mention", "muted"],
  ]);

  const unverifiedSend = composerCapabilityRows(descriptor({ send: "unknown" }));
  assert.equal(unverifiedSend[0]?.capability, "send");
  assert.equal(unverifiedSend[0]?.tone, "muted");
  assert.equal(unverifiedSend[0]?.label, "Unknown");
});

test("native slash is only intercepted when the Provider declares it unsupported", () => {
  const codex = descriptor({ slash: "unsupported" });
  assert.equal(nativeSlashMode(codex), "blocked");
  assert.equal(
    nativeSlashBlockReason(codex),
    "Native slash commands are not available in this composer.",
  );

  const agy = descriptor({ slash: "unknown" });
  assert.equal(nativeSlashMode(agy), "passthrough");
  assert.equal(nativeSlashBlockReason(agy), null);

  const supported = descriptor({ slash: "supported" });
  assert.equal(nativeSlashMode(supported), "passthrough");
  assert.equal(nativeSlashBlockReason(supported), null);

  // A failed descriptor fetch is not Provider evidence; keep the legacy guard.
  assert.equal(nativeSlashMode(null), "blocked");
  assert.equal(
    nativeSlashBlockReason(null),
    "Provider capability metadata is unavailable, so native slash commands cannot be verified here.",
  );
});

test("descriptor provenance keeps native PTY input separate from the Composer", () => {
  assert.equal(nativeInputChannel(null, "slash"), "unknown");
  assert.equal(nativeInputChannel(descriptor({}), "mention"), "unknown");

  const codex = {
    ...descriptor({ slash: "unsupported", mention: "unsupported" }),
    nativeInput: { slash: "native-pty", mention: "native-pty" },
  };
  // The structured Composer is still blocked, but the reason points at the
  // Provider terminal instead of implying the CLI has no slash commands.
  assert.equal(nativeSlashMode(codex), "blocked");
  assert.equal(
    nativeSlashBlockReason(codex),
    "Native slash commands run in the Provider terminal, not in this composer.",
  );
  assert.equal(nativeInputLabel(nativeInputChannel(codex, "slash")), "Native terminal");
  assert.equal(nativeInputChannel(codex, "mention"), "native-pty");

  const transcriptOnly = {
    ...descriptor({ slash: "unsupported" }),
    nativeInput: { slash: "native-transcript", mention: "unsupported" },
  };
  assert.equal(
    nativeSlashBlockReason(transcriptOnly),
    "Native slash commands only appear in the Provider transcript; this composer cannot run them.",
  );
  assert.equal(nativeInputLabel("native-transcript"), "Transcript only");
});

test("line-start slash and native mention stay untouched when the Provider owns them", () => {
  for (const support of ["supported", "unknown"] as const) {
    const providerOwned = descriptor({ slash: support, mention: support });
    assert.equal(nativeSlashMode(providerOwned), "passthrough");
    assert.equal(nativeSlashBlockReason(providerOwned), null);
    assert.equal(composerMentionMode(providerOwned), "passthrough");
  }

  const unsupported = descriptor({ slash: "unsupported", mention: "unsupported" });
  assert.equal(nativeSlashMode(unsupported), "blocked");
  assert.equal(composerMentionMode(unsupported), "picker");
});

test("an SSH Codex terminal names the Gateway-local file semantics", () => {
  assert.equal(
    sshCodexTerminalNotice("ssh", "codex"),
    "Codex runs on the Gateway. Its terminal and @ file suggestions use Gateway-local files, and selected file contents may be sent to the remote session.",
  );
  assert.equal(sshCodexTerminalNotice("local", "codex"), null);
  assert.equal(sshCodexTerminalNotice("ssh", "claude-code"), null);
  assert.equal(sshCodexTerminalNotice(null, "codex"), null);
});

test("the workbench @ picker never swallows an undeclared native mention channel", () => {
  assert.equal(composerMentionMode(descriptor({ mention: "unsupported" })), "picker");
  assert.equal(composerMentionMode(descriptor({ mention: "unknown" })), "passthrough");
  assert.equal(composerMentionMode(descriptor({ mention: "supported" })), "passthrough");
  // Without a descriptor the Provider may still parse `@`; do not capture it.
  assert.equal(composerMentionMode(null), "passthrough");
});

test("send and interrupt stay closed for unverified write paths", () => {
  assert.equal(composerSendAllowed(null), true);
  assert.equal(composerSendAllowed(descriptor({ send: "supported" })), true);
  assert.equal(composerSendAllowed(descriptor({ send: "unknown" })), false);
  assert.equal(composerSendAllowed(descriptor({ send: "unsupported" })), false);

  assert.equal(composerInterruptAllowed(null), true);
  assert.equal(composerInterruptAllowed(descriptor({ interrupt: "supported" })), true);
  assert.equal(composerInterruptAllowed(descriptor({ interrupt: "unknown" })), false);
  assert.equal(composerInterruptAllowed(descriptor({ interrupt: "unsupported" })), false);
});

test("send block reasons follow the same capability evidence as the guard", () => {
  assert.equal(composerSendBlockReason(null), null);
  assert.equal(composerSendBlockReason(descriptor({ send: "supported" })), null);
  assert.equal(
    composerSendBlockReason(descriptor({ send: "unsupported" })),
    "This Provider does not support sending from the workbench.",
  );
  assert.equal(
    composerSendBlockReason(descriptor({ send: "unknown" })),
    "Sending stays unavailable until this Provider reports send support.",
  );
});

test("Claude input only opens through a verified terminal capability", () => {
  const local = claudeComposerState(
    descriptor({ send: "unsupported", terminal: "supported" }),
  );
  assert.equal(local.mode, "terminal");
  assert.equal(local.headline, "Claude Code runs in its native terminal");
  assert.match(local.detail, /Claude handles \/, @ and approval prompts itself/);
  // Writable means raw PTY bytes, not a structured turn acknowledgement.
  assert.match(local.detail, /raw terminal bytes/);
  assert.match(local.detail, /not that a turn completed/);

  // SSH Claude reports terminal=unsupported; it must not claim a terminal.
  const ssh = claudeComposerState(descriptor({ terminal: "unsupported" }));
  assert.equal(ssh.mode, "blocked");
  assert.equal(ssh.headline, "Claude Code has no verified terminal on this Host");
  assert.match(ssh.detail, /SSH Claude Host/);

  const unknownTerminal = claudeComposerState(descriptor({ terminal: "unknown" }));
  assert.equal(unknownTerminal.mode, "blocked");
  assert.match(unknownTerminal.detail, /Terminal support is unknown/);

  const unavailable = claudeComposerState({
    ...descriptor({ terminal: "supported" }),
    availability: "unsupported",
  });
  assert.equal(unavailable.mode, "blocked");
  assert.equal(unavailable.headline, "Claude Code input is unavailable");

  // A failed descriptor read is not evidence of a terminal or a send path.
  const missing = claudeComposerState(null);
  assert.equal(missing.mode, "blocked");
  assert.match(missing.detail, /could not be loaded/);
});

test("a Host-scoped descriptor is never rendered for a different Host", () => {
  const bound = { hostId: "host-a", descriptor: descriptor({ terminal: "supported" }) };
  assert.equal(capabilityBoundToHost(bound, "host-a")?.capabilities.terminal, "supported");

  // A direct switch to another Host must stay in the loading state instead of
  // briefly reusing host-a's terminal claim.
  assert.equal(capabilityBoundToHost(bound, "host-b"), undefined);
  assert.equal(capabilityBoundToHost(bound, null), undefined);
  assert.equal(capabilityBoundToHost(undefined, "host-a"), undefined);

  // A failed read is still bound to its Host and renders the blocked notice.
  assert.equal(capabilityBoundToHost({ hostId: "host-a", descriptor: null }, "host-a"), null);
  assert.equal(capabilityBoundToHost({ hostId: "host-a", descriptor: null }, "host-b"), undefined);
});

function claudeDescriptor(
  overrides: Partial<Record<string, CapabilitySupport>> = {},
): ProviderCapabilityDescriptor {
  return { ...descriptor(overrides), provider: "claude-code" };
}

function mapping(overrides: Partial<PathMapping> = {}): PathMapping {
  return {
    id: "mapping-a",
    hostId: "host-a",
    workspaceId: "workspace-a",
    localRoot: null,
    hostRoot: "/srv/repo",
    state: "verified",
    platform: "posix",
    caseSensitivity: "sensitive",
    homePath: null,
    verifiedAt: 1,
    errorCode: null,
    error: null,
    ...overrides,
  };
}

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "workspace-a",
    projectId: null,
    hostId: "host-a",
    cwd: "/srv/repo",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
    verification: mapping(),
    ...overrides,
  };
}

const readyInput = {
  descriptor: claudeDescriptor({ terminal: "supported" }),
  hostKind: "local",
  hostId: "host-a",
  sessionCwd: "/srv/repo",
  workspaces: [] as Workspace[],
};

test("Claude readiness names a missing CLI and follows the descriptor for SSH", () => {
  const needsBinary = claudeTerminalReadiness({
    ...readyInput,
    descriptor: claudeDescriptor({ terminal: "unsupported" }),
  });
  assert.equal(needsBinary.mode, "needs_binary");
  assert.match(needsBinary.detail, /Claude CLI path/);

  const ssh = claudeTerminalReadiness({
    ...readyInput,
    descriptor: claudeDescriptor({ terminal: "unsupported" }),
    hostKind: "ssh",
  });
  assert.equal(ssh.mode, "needs_binary");
  assert.match(ssh.detail, /Claude CLI path/);

  const sshReady = claudeTerminalReadiness({
    ...readyInput,
    descriptor: claudeDescriptor({ terminal: "supported" }),
    hostKind: "ssh",
    workspaces: [workspace()],
  });
  assert.equal(sshReady.mode, "ready");
  assert.equal(sshReady.workspace?.id, "workspace-a");

  const missing = claudeTerminalReadiness({ ...readyInput, descriptor: null });
  assert.equal(missing.mode, "blocked");

  const unavailable = claudeTerminalReadiness({
    ...readyInput,
    descriptor: { ...claudeDescriptor({ terminal: "supported" }), availability: "unsupported" },
  });
  assert.equal(unavailable.mode, "blocked");
});

test("Claude readiness only opens on an exactly verified Workspace root", () => {
  const unregistered = claudeTerminalReadiness(readyInput);
  assert.equal(unregistered.mode, "needs_workspace");
  assert.equal(unregistered.action, "register");
  assert.equal(unregistered.workspace, null);

  const unverified = claudeTerminalReadiness({
    ...readyInput,
    workspaces: [workspace({ verification: mapping({ state: "failed", hostRoot: null }) })],
  });
  assert.equal(unverified.mode, "needs_workspace");
  assert.equal(unverified.action, "verify");
  assert.equal(unverified.workspace?.id, "workspace-a");

  const ready = claudeTerminalReadiness({ ...readyInput, workspaces: [workspace()] });
  assert.equal(ready.mode, "ready");
  assert.equal(ready.action, null);
  assert.equal(ready.workspace?.id, "workspace-a");

  // A verified state without a canonical root cannot authorize a PTY.
  const noRoot = claudeTerminalReadiness({
    ...readyInput,
    workspaces: [workspace({ verification: mapping({ hostRoot: null }) })],
  });
  assert.equal(noRoot.mode, "needs_workspace");
  assert.equal(noRoot.action, "verify");

  const otherHost = claudeTerminalReadiness({
    ...readyInput,
    workspaces: [workspace({ hostId: "host-b" })],
  });
  assert.equal(otherHost.mode, "needs_workspace");
  assert.equal(otherHost.action, "register");

  // A subdirectory is not the verified root; the hint must not widen scope.
  const subdir = claudeTerminalReadiness({
    ...readyInput,
    sessionCwd: "/srv/repo/src",
    workspaces: [workspace()],
  });
  assert.equal(subdir.mode, "needs_workspace");
  assert.equal(subdir.action, "register");
});

test("Claude readiness compares the persisted canonical root, not the registered alias", () => {
  const alias = workspace({
    cwd: "/link/repo",
    verification: mapping({ hostRoot: "/real/repo" }),
  });
  // The backend compares its canonical hostRoot with the session directory, so
  // a registered alias cwd must not be reported ready.
  const aliasCwd = claudeTerminalReadiness({
    ...readyInput,
    sessionCwd: "/link/repo",
    workspaces: [alias],
  });
  assert.equal(aliasCwd.mode, "blocked");
  assert.equal(aliasCwd.action, null);
  assert.match(aliasCwd.detail, /\/real\/repo/);

  // A canonical session cwd is authorized by the mapping even when the
  // registered Workspace row still names the alias.
  const canonicalCwd = claudeTerminalReadiness({
    ...readyInput,
    sessionCwd: "/real/repo",
    workspaces: [alias],
  });
  assert.equal(canonicalCwd.mode, "ready");
  assert.equal(canonicalCwd.workspace?.id, "workspace-a");
});

test("Claude registration matching mirrors the server duplicate normalization", () => {
  // C:\repo and C:/repo are one registration target; readiness must offer the
  // existing row instead of looping through createWorkspace -> 409.
  const windowsRow = workspace({
    cwd: "C:\\repo",
    verification: mapping({
      state: "failed",
      hostRoot: null,
      platform: "win32",
      caseSensitivity: "insensitive",
    }),
  });
  const matched = claudeTerminalReadiness({
    ...readyInput,
    sessionCwd: "C:/repo",
    workspaces: [windowsRow],
  });
  assert.equal(matched.mode, "needs_workspace");
  assert.equal(matched.action, "verify");
  assert.equal(matched.workspace?.id, "workspace-a");

  // POSIX trailing separators are normalized away by both sides.
  const posix = claudeTerminalReadiness({
    ...readyInput,
    sessionCwd: "/srv/repo/",
    workspaces: [workspace()],
  });
  assert.equal(posix.mode, "ready");
});

test("Claude canonical comparison follows the persisted case semantics", () => {
  const insensitive = workspace({
    cwd: "C:\\Repo",
    verification: mapping({
      hostRoot: "C:\\Repo",
      platform: "win32",
      caseSensitivity: "insensitive",
    }),
  });
  assert.equal(
    claudeTerminalReadiness({
      ...readyInput,
      sessionCwd: "c:/repo",
      workspaces: [insensitive],
    }).mode,
    "ready",
  );

  const sensitive = workspace({
    cwd: "C:\\Repo",
    verification: mapping({
      hostRoot: "C:\\Repo",
      platform: "win32",
      caseSensitivity: "sensitive",
    }),
  });
  const mismatched = claudeTerminalReadiness({
    ...readyInput,
    sessionCwd: "c:/repo",
    workspaces: [sensitive],
  });
  assert.equal(mismatched.mode, "blocked");
  assert.equal(mismatched.action, null);
});

test("Claude readiness waits for a transcript detail bound to Host and session", () => {
  assert.equal(claudeDetailFor(null, "host-a", "claude:x"), null);
  const stale = { hostId: "host-a", sessionId: "claude:old", cwd: "/srv/repo" };
  assert.equal(claudeDetailFor(stale, "host-a", "claude:new"), null);
  assert.equal(claudeDetailFor(stale, "host-b", "claude:old"), null);
  assert.equal(claudeDetailFor(stale, null, null), null);
  const current = { hostId: "host-a", sessionId: "claude:new", cwd: "/srv/repo" };
  assert.deepEqual(claudeDetailFor(current, "host-a", "claude:new"), current);
});

test("Claude setup spinner and error stay with the Host and session that started them", () => {
  assert.equal(claudeSetupFor(null, "host-a:claude:x"), null);
  assert.equal(
    claudeSetupFor({ key: "host-a:claude:x", busy: true, error: "" }, "host-a:claude:y"),
    null,
  );
  const here = claudeSetupFor(
    { key: "host-a:claude:x", busy: true, error: "failed" },
    "host-a:claude:x",
  );
  assert.equal(here?.busy, true);
  assert.equal(here?.error, "failed");
});

test("Claude readiness respects persisted Windows semantics and a missing cwd", () => {
  const ready = claudeTerminalReadiness({
    ...readyInput,
    sessionCwd: "c:\\Repo\\",
    workspaces: [
      workspace({
        cwd: "C:\\Repo",
        verification: mapping({
          hostRoot: "C:\\Repo",
          platform: "win32",
          caseSensitivity: "insensitive",
        }),
      }),
    ],
  });
  assert.equal(ready.mode, "ready");

  const noCwd = claudeTerminalReadiness({ ...readyInput, sessionCwd: null });
  assert.equal(noCwd.mode, "blocked");
  assert.match(noCwd.detail, /working directory/);
});
