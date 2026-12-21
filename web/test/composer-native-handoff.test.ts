import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type {
  CapabilitySupport,
  NativeInputChannel,
  ProviderCapabilityDescriptor,
  ProviderId,
} from "../src/lib/api";
import { ComposerInputHandoff } from "../src/components/ComposerInputHandoff";
import { isNativeMentionCandidate, nativeDraftSyntax } from "../src/lib/inputSemantics";
import { mentionChipView, mentionSendError } from "../src/lib/mentions";
import {
  nativeTerminalHandoff,
  providerInputEvidence,
} from "../src/lib/providerCapability";
import { setLocale } from "../src/i18n/store";
import { terminalPasteFrame } from "../src/lib/terminalHandoff";

function descriptor(
  provider: ProviderId,
  capabilities: Partial<Record<string, CapabilitySupport>>,
  nativeInput: {
    slash: NativeInputChannel;
    mention: NativeInputChannel;
  },
): ProviderCapabilityDescriptor {
  return {
    provider,
    availability: "available",
    adapterMode:
      provider === "claude-code"
        ? "pty-opaque"
        : provider === "agy"
          ? "acp"
          : "native-structured",
    version: null,
    capabilities: {
      discover: "supported",
      read: "supported",
      stream: "supported",
      send: "supported",
      interrupt: "supported",
      imageInput: capabilities.imageInput ?? "unsupported",
      approval: "supported",
      fork: "unsupported",
      slash: capabilities.slash ?? "unsupported",
      mention: capabilities.mention ?? "unsupported",
      terminal: capabilities.terminal ?? "unsupported",
    },
    nativeInput,
    probe: null,
  };
}

const codexPty = descriptor(
  "codex",
  { send: "supported", slash: "unsupported", mention: "unsupported" },
  { slash: "native-pty", mention: "native-pty" },
);

test("the capability matrix names both the Composer and native surfaces", () => {
  assert.deepEqual(providerInputEvidence(codexPty), {
    composer: { slash: "unsupported", mention: "unsupported" },
    native: { slash: "native-pty", mention: "native-pty" },
  });

  const claude = descriptor(
    "claude-code",
    { send: "unsupported", terminal: "supported" },
    { slash: "native-pty", mention: "native-pty" },
  );
  assert.deepEqual(providerInputEvidence(claude), {
    composer: { slash: "unsupported", mention: "unsupported" },
    native: { slash: "native-pty", mention: "native-pty" },
  });

  const agyAcp = descriptor(
    "agy",
    { slash: "supported", mention: "unsupported" },
    { slash: "native-transcript", mention: "unsupported" },
  );
  assert.deepEqual(providerInputEvidence(agyAcp), {
    composer: { slash: "supported", mention: "unsupported" },
    native: { slash: "native-transcript", mention: "unsupported" },
  });

  const agyStreamJson = descriptor(
    "agy",
    { slash: "unknown", mention: "unknown" },
    { slash: "unknown", mention: "unknown" },
  );
  assert.deepEqual(providerInputEvidence(agyStreamJson), {
    composer: { slash: "unknown", mention: "unknown" },
    native: { slash: "unknown", mention: "unknown" },
  });
  assert.deepEqual(providerInputEvidence(null), {
    composer: { slash: "unknown", mention: "unknown" },
    native: { slash: "unknown", mention: "unknown" },
  });
});

test("native CLI syntax offers a terminal only with PTY evidence", () => {
  const draft = "  /review\n@src/file.ts\nkeep this line\n";
  const codex = nativeTerminalHandoff(codexPty, draft);
  assert.equal(codex.visible, true);
  assert.equal(codex.actionAvailable, true);
  assert.deepEqual(codex.syntax, { slash: true, mention: true });
  assert.equal(codex.blocker, null);

  const proxy = descriptor(
    "codex",
    { send: "supported", slash: "unsupported", mention: "unsupported" },
    { slash: "unsupported", mention: "unsupported" },
  );
  const blocked = nativeTerminalHandoff(proxy, draft);
  assert.equal(blocked.visible, true);
  assert.equal(blocked.actionAvailable, false);
  assert.equal(blocked.blocker, "unsupported");

  const unknown = nativeTerminalHandoff(null, draft);
  assert.equal(unknown.visible, true);
  assert.equal(unknown.actionAvailable, false);
  assert.equal(unknown.blocker, "unknown");

  // Older descriptors omit nativeInput. Missing evidence must stay unknown.
  const legacy = nativeTerminalHandoff({ ...codexPty, nativeInput: undefined }, "/review");
  assert.equal(legacy.actionAvailable, false);
  assert.equal(legacy.blocker, "unknown");

  // ACP handles slash commands through its structured prompt path; it must not
  // be redirected to a terminal merely because the text begins with `/`.
  const agyAcp = descriptor(
    "agy",
    { slash: "supported", mention: "unsupported" },
    { slash: "native-transcript", mention: "unsupported" },
  );
  assert.equal(nativeTerminalHandoff(agyAcp, "/review").visible, false);
  const agyMention = nativeTerminalHandoff(agyAcp, "see @src/file.ts");
  assert.equal(agyMention.visible, true);
  assert.equal(agyMention.actionAvailable, false);
  assert.equal(agyMention.blocker, "unsupported");

  assert.equal(nativeTerminalHandoff(codexPty, "plain prompt").visible, false);
  assert.equal(
    nativeTerminalHandoff(codexPty, "mail jane@example.com").visible,
    false,
  );
});

test("bracketed terminal paste preserves the exact draft", () => {
  const draft = "  /review\n@src/file.ts\nkeep this line\n";
  const frame = terminalPasteFrame(draft);
  assert.equal(frame, `\x1b[200~${draft}\x1b[201~`);
  assert.equal(frame.slice(6, -6), draft);
  assert.equal(frame.includes("\r"), false);
});

test("the workbench @session chip is separate from typed CLI @file syntax", () => {
  const draft = "please review @src/file.ts";
  assert.deepEqual(nativeDraftSyntax(draft), { slash: false, mention: true });

  const citation = {
    snapshotId: "snapshot-1",
    readOnly: true,
    snapshotState: "frozen",
    capturedAt: 10,
    frozenAt: 10,
    identity: {
      providerId: "codex" as const,
      providerInstanceId: null,
      hostId: "host-a",
      nativeId: "thread-a",
    },
    identityKey: "conversation:v1:fixture",
    source: {
      providerId: "codex" as const,
      hostId: "host-a",
      nativeId: "thread-a",
      href: "/hosts/host-a/sessions/thread-a",
    },
    summary: {
      title: "Planning notes",
      preview: "A bounded preview",
      workspaceId: null,
      updatedAt: 10,
      status: "idle",
    },
    turns: [],
    items: [
      { turnId: "turn-1", itemId: "item-1", type: "userMessage", text: "hello" },
    ],
    text: "hello",
    truncated: false,
    omittedItemIds: [],
  };
  const chip = mentionChipView(citation, "Dev box");
  assert.equal(chip.title, "Planning notes");
  assert.equal(chip.source, "Codex · Dev box");
  assert.equal(chip.itemCount, 1);
  assert.equal(chip.snapshot, "Frozen snapshot");

  // A citation is structured chip state; it is never parsed from typed text.
  assert.equal(isNativeMentionCandidate(chip.title), false);
  assert.equal(mentionSendError(1, true), null);
  assert.match(mentionSendError(1, false) ?? "", /not supported/);
});

test("handoff UI exposes an action or an explicit unavailable reason", () => {
  setLocale("zh-CN");
  const draft = "/review\n@src/file.ts";
  const available = renderToStaticMarkup(
    createElement(ComposerInputHandoff, {
      descriptor: codexPty,
      draft,
      providerLabel: "Codex",
      onOpenTerminal: () => undefined,
    }),
  );
  assert.match(available, /composer-handoff/);
  assert.match(available, /原生输入需要使用 Provider 终端/);
  assert.match(available, /结构化输入/);
  assert.match(available, /Codex 终端/);
  assert.match(available, /在 Codex 终端打开草稿/);
  assert.match(available, /原生终端/);
  assert.match(available, /草稿保留在输入框/);

  const noTerminal = renderToStaticMarkup(
    createElement(ComposerInputHandoff, {
      descriptor: descriptor(
        "codex",
        { slash: "unsupported", mention: "unsupported" },
        { slash: "unsupported", mention: "unsupported" },
      ),
      draft,
      providerLabel: "Codex",
      onOpenTerminal: () => undefined,
    }),
  );
  assert.match(noTerminal, /未提供原生终端/);
  assert.doesNotMatch(noTerminal, /composer-handoff__action/);

  const unknown = renderToStaticMarkup(
    createElement(ComposerInputHandoff, {
      descriptor: null,
      draft,
      providerLabel: "Codex",
      onOpenTerminal: () => undefined,
    }),
  );
  assert.match(unknown, /原生终端支持未知/);
  assert.doesNotMatch(unknown, /composer-handoff__action/);

  setLocale("en-US");
  const english = renderToStaticMarkup(
    createElement(ComposerInputHandoff, {
      descriptor: codexPty,
      draft,
      providerLabel: "Codex",
      onOpenTerminal: () => undefined,
    }),
  );
  assert.match(english, /Native input needs the Provider terminal/);
  assert.match(english, /Open draft in Codex terminal/);
  assert.match(english, /The draft stays in the composer/);
});
