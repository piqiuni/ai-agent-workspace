import assert from "node:assert/strict";
import test from "node:test";

import type { CapabilitySupport, ProviderCapabilityDescriptor } from "../src/lib/api";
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
  nativeSlashBlockReason,
  nativeSlashMode,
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
      ["slash", "Native /", "Not supported"],
      ["mention", "Native @", "Not supported"],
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
