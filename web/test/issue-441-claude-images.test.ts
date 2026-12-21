import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { api, type ProviderCapabilityDescriptor } from "../src/lib/api";
import { configureHubClient, createHubClient } from "../src/lib/api/core";
import { messageAttachments } from "../src/lib/api/sessions";
import { setLocale, tNow } from "../src/i18n/store";
import {
  composerImageInputAllowed,
  composerImageInputBlockReason,
} from "../src/lib/providerCapability";
import {
  composerAttachmentState,
  composerImageFileError,
  pastedImageFiles,
} from "../src/components/composer/composerAttachments";

function descriptor(
  imageInput: "supported" | "unsupported" | "unknown",
  provider: ProviderCapabilityDescriptor["provider"] = "claude-code",
): ProviderCapabilityDescriptor {
  return {
    provider,
    availability: "available",
    version: null,
    capabilities: {
      discover: "supported",
      read: "supported",
      stream: "unsupported",
      send: "supported",
      interrupt: "supported",
      imageInput,
      approval: "unsupported",
      fork: "unsupported",
      slash: "unsupported",
      mention: "unsupported",
      terminal: "supported",
    },
    probe: null,
  };
}

function file(name: string, type: string, size: number): File {
  return { name, type, size } as unknown as File;
}

test("Composer gates image input by explicit Provider and session capability", () => {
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

  const blocked = composerAttachmentState({
    attachmentCount: 1,
    isCrossAgentHandoff: false,
    imageInputAllowed: false,
    imageInputBlockReason: "unsupported here",
    hasSession: true,
    t: tNow,
  });
  assert.equal(blocked.attachmentsBlockReason, "unsupported here");
  assert.equal(blocked.imageWarning, "unsupported here");
});

test("Claude image choices accept bounded PNG/JPEG/GIF/WebP batches", () => {
  setLocale("en-US");
  assert.equal(
    composerImageFileError(
      [
        file("one.png", "image/png", 1024),
        file("two.webp", "image/webp", 2048),
      ],
      "claude-code",
      0,
      tNow,
    ),
    null,
  );
  assert.match(
    composerImageFileError([file("vector.svg", "image/svg+xml", 20)], "claude-code", 0, tNow) ?? "",
    /not a supported image format/,
  );
  assert.match(
    composerImageFileError(
      [file("large.png", "image/png", 5 * 1024 * 1024 + 1)],
      "claude-code",
      0,
      tNow,
    ) ?? "",
    /larger than 5 MB/,
  );
  assert.match(
    composerImageFileError([file("one.png", "image/png", 10)], "claude-code", 20, tNow) ?? "",
    /At most 20 images/,
  );
});

test("Codex image acceptance remains unchanged", () => {
  assert.equal(
    composerImageFileError([file("scan.tiff", "image/tiff", 20 * 1024 * 1024)], "codex", 25, tNow),
    null,
  );
});

test("clipboard files and opaque attachment serialization stay browser-safe", () => {
  const png = file("pixel.png", "image/png", 16);
  const transfer = {
    items: [
      { kind: "file", type: "image/png", getAsFile: () => png },
      { kind: "string", type: "text/plain", getAsFile: () => null },
    ],
  } as unknown as DataTransfer;
  assert.deepEqual(pastedImageFiles(transfer), [png]);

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
});

test("Composer wires file selection, paste, and unsupported pre-send feedback", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(
    path.resolve(here, "../src/components/Composer.tsx"),
    "utf8",
  );
  assert.match(source, /ComposerImageFileInput/);
  assert.match(source, /onPaste=\{onPaste\}/);
  assert.match(source, /composerImageInputBlockReason\(capability, t\)/);
  assert.match(source, /Boolean\(attachmentsBlockReason\)/);
});

test("capability requests carry the selected session id", async () => {
  const calls: string[] = [];
  configureHubClient(
    createHubClient({
      baseUrl: "http://hub.test/api",
      fetcher: async (input) => {
        calls.push(String(input));
        return new Response(
          JSON.stringify({ hostId: "host-1", providers: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    }),
  );
  await api.providerCapabilities("host-1", "claude:session-1");
  assert.equal(
    calls[0],
    "http://hub.test/api/providers?hostId=host-1&sessionId=claude%3Asession-1",
  );
});
