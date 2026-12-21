import assert from "node:assert/strict";
import test from "node:test";

import { api, type ProviderCapabilityDescriptor } from "../src/lib/api";
import { configureHubClient, createHubClient } from "../src/lib/api/core";
import { messageAttachments } from "../src/lib/api/sessions";
import {
  composerImageInputAllowed,
  composerImageInputBlockReason,
} from "../src/lib/providerCapability";
import {
  COMPOSER_IMAGE_LIMITS,
  composerImageFileError,
  createComposerImageBatchGate,
} from "../src/components/composer/composerAttachments";
import { setLocale, tNow } from "../src/i18n/store";

function descriptor(
  imageInput: "supported" | "unsupported" | "unknown",
  provider: ProviderCapabilityDescriptor["provider"] = "agy",
): ProviderCapabilityDescriptor {
  return {
    provider,
    availability: "available",
    version: null,
    capabilities: {
      discover: "supported",
      read: "supported",
      stream: "supported",
      send: "supported",
      interrupt: "supported",
      imageInput,
      approval: "supported",
      fork: "unsupported",
      slash: "supported",
      mention: "unsupported",
      terminal: "unsupported",
    },
    probe: null,
  };
}

test("Composer gates image input by explicit Provider capability", () => {
  setLocale("en-US");
  assert.equal(composerImageInputAllowed(descriptor("supported")), true);
  assert.equal(composerImageInputBlockReason(descriptor("supported"), tNow), null);
  assert.equal(composerImageInputAllowed(descriptor("unsupported")), false);
  assert.match(
    composerImageInputBlockReason(descriptor("unsupported"), tNow) ?? "",
    /unavailable for this Provider or session mode/,
  );
  assert.match(
    composerImageInputBlockReason(descriptor("unknown"), tNow) ?? "",
    /not verified for this session/,
  );
  assert.match(
    composerImageInputBlockReason(null, tNow) ?? "",
    /capability metadata is unavailable/,
  );

  setLocale("zh-CN");
  assert.match(
    composerImageInputBlockReason(descriptor("unsupported"), tNow) ?? "",
    /当前 Provider 或会话模式不支持图片输入/,
  );
  setLocale("en-US");
});

test("Composer applies count, per-file, and aggregate image limits before upload", () => {
  const translate = (key: string, vars?: Record<string, string | number>) =>
    `${key}:${JSON.stringify(vars ?? {})}`;
  const file = (name: string, size: number) =>
    ({ name, size, type: "image/png" }) as File;

  assert.equal(COMPOSER_IMAGE_LIMITS.claude.maxTotalBytes, 25 * 1024 * 1024);
  assert.equal(COMPOSER_IMAGE_LIMITS.agy.maxTotalBytes, 24 * 1024 * 1024);
  assert.match(
    composerImageFileError(
      Array.from({ length: 21 }, (_, index) => file(`${index}.png`, 1)),
      "claude-code",
      translate,
    ) ?? "",
    /imageTooMany/,
  );
  assert.match(
    composerImageFileError(
      Array.from({ length: 6 }, (_, index) => file(`${index}.png`, 5 * 1024 * 1024)),
      "claude-code",
      translate,
    ) ?? "",
    /imageTotalTooLarge.*25/,
  );
  assert.match(
    composerImageFileError(
      [file("two-mib.png", 2 * 1024 * 1024)],
      "claude-code",
      translate,
      Array.from({ length: 3 }, () => ({ bytes: 8 * 1024 * 1024 })),
    ) ?? "",
    /imageTotalTooLarge.*25/,
  );
  assert.match(
    composerImageFileError(
      Array.from({ length: 4 }, (_, index) => file(`${index}.png`, 8 * 1024 * 1024)),
      "agy",
      translate,
    ) ?? "",
    /imageTotalTooLarge.*24/,
  );
});

test("Composer rejects overlapping paste/upload batches until the first finishes", async () => {
  for (const provider of ["claude-code", "agy"] as const) {
    const gate = createComposerImageBatchGate();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let uploads = 0;
    const upload = async (label: string) => {
      if (!gate.tryStart()) return `${provider}:${label}:rejected`;
      uploads += 1;
      await pending;
      gate.finish();
      return `${provider}:${label}:uploaded`;
    };

    const first = upload("paste-1");
    assert.equal(await upload("paste-2"), `${provider}:paste-2:rejected`);
    assert.equal(uploads, 1);
    assert.equal(gate.active, true);
    release();
    assert.equal(await first, `${provider}:paste-1:uploaded`);
    assert.equal(gate.active, false);
    assert.equal(await upload("paste-3"), `${provider}:paste-3:uploaded`);
  }
});

test("Web attachment serialization keeps opaque tokens and safe data URLs", () => {
  assert.deepEqual(
    messageAttachments([
      {
        kind: "image",
        url: "/api/hosts/host-1/media?media=tok-1",
        media: "tok-1",
        name: "pixel.png",
      },
    ]),
    [{ type: "localImage", media: "tok-1" }],
  );
  assert.deepEqual(
    messageAttachments([
      {
        kind: "image",
        url: "data:image/png;base64,AAAA",
        name: "pixel.png",
      },
    ]),
    [{ type: "image", url: "data:image/png;base64,AAAA" }],
  );
  assert.deepEqual(
    messageAttachments([
      {
        kind: "image",
        url: "/api/hosts/host-1/media?media=tok-2",
        path: "pixel.png",
        workspaceId: "ws-1",
      },
    ]),
    [{ type: "localImage", path: "pixel.png", workspaceId: "ws-1" }],
  );
});

test("AGY send and capability requests carry session-scoped image data", async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  configureHubClient(
    createHubClient({
      baseUrl: "http://hub.test/api",
      fetcher: async (input, init) => {
        const url = String(input);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
        calls.push({ url, body });
        return new Response(
          JSON.stringify({ ok: true, mode: "start", providers: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    }),
  );

  await api.agySend("host-1", "agy:conv-1", "inspect", {
    images: [
      {
        kind: "image",
        url: "/api/hosts/host-1/media?media=tok-1",
        media: "tok-1",
        name: "pixel.png",
      },
    ],
  });
  await api.providerCapabilities("host-1", "agy:conv-1");

  assert.match(calls[0]?.url ?? "", /\/hosts\/host-1\/agy\/conversations\/agy%3Aconv-1\/messages$/);
  assert.deepEqual(calls[0]?.body, {
    text: "inspect",
    attachments: [{ type: "localImage", media: "tok-1" }],
  });
  assert.equal(
    calls[1]?.url,
    "http://hub.test/api/providers?hostId=host-1&sessionId=agy%3Aconv-1",
  );
});
