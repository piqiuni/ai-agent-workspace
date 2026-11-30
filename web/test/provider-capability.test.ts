import assert from "node:assert/strict";
import test from "node:test";

import type { CapabilitySupport, ProviderCapabilityDescriptor } from "../src/lib/api";
import {
  availabilityLabel,
  capabilityLabel,
  capabilityStatusRow,
  capabilitySupport,
  capabilityTone,
  composerCapabilityRows,
  composerInterruptAllowed,
  composerMentionMode,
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
});

test("the workbench @ picker never swallows an undeclared native mention channel", () => {
  assert.equal(composerMentionMode(descriptor({ mention: "unsupported" })), "picker");
  assert.equal(composerMentionMode(descriptor({ mention: "unknown" })), "passthrough");
  assert.equal(composerMentionMode(descriptor({ mention: "supported" })), "passthrough");
  assert.equal(composerMentionMode(null), "picker");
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
