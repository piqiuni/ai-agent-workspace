import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  extractClipboardPaste,
  handleComposerPasteEvent,
  pastedImageFiles,
} from "../src/components/composer/composerAttachments";
import { loadCss } from "./cssStyles";

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, "../src/styles");

function makeClipboardData(options: {
  images?: Array<{ name: string; type: string }>;
  text?: string;
  itemsOnly?: boolean;
}): DataTransfer {
  const files = (options.images ?? []).map(
    (entry) => new File(["img"], entry.name, { type: entry.type }),
  );
  const items = files.map((file) => ({
    kind: "file",
    type: file.type,
    getAsFile: () => file,
  }));
  if (typeof options.text === "string" && options.text.length > 0) {
    items.push({
      kind: "string",
      type: "text/plain",
      getAsFile: () => null,
    } as unknown as (typeof items)[number]);
  }
  return {
    items: options.itemsOnly ? items : items,
    files: options.itemsOnly ? ([] as unknown as FileList) : (files as unknown as FileList),
    getData: (format: string) => (format === "text/plain" ? options.text ?? "" : ""),
  } as unknown as DataTransfer;
}

test("mixed clipboard paste preserves text by skipping preventDefault while attaching images", () => {
  const attached: File[][] = [];
  let prevented = false;
  const clipboardData = makeClipboardData({
    images: [{ name: "shot.png", type: "image/png" }],
    text: "请帮我看看这张截图里的报错",
  });

  const result = handleComposerPasteEvent(
    {
      clipboardData,
      preventDefault: () => {
        prevented = true;
      },
    },
    (files) => {
      attached.push([...files]);
    },
  );

  assert.equal(result.hasText, true);
  assert.equal(result.text, "请帮我看看这张截图里的报错");
  assert.equal(result.images.length, 1);
  assert.equal(result.prevented, false);
  assert.equal(prevented, false, "mixed paste must not block native text insertion");
  assert.equal(attached.length, 1);
  assert.equal(attached[0]?.[0]?.name, "shot.png");
});

test("image-only paste calls preventDefault and attaches images; text-only paste does nothing special", () => {
  const attached: File[][] = [];
  let prevented = false;

  const imageOnly = handleComposerPasteEvent(
    {
      clipboardData: makeClipboardData({
        images: [{ name: "only.webp", type: "image/webp" }],
        text: "",
      }),
      preventDefault: () => {
        prevented = true;
      },
    },
    (files) => {
      attached.push([...files]);
    },
  );
  assert.equal(imageOnly.prevented, true);
  assert.equal(prevented, true);
  assert.equal(attached.length, 1);
  assert.equal(attached[0]?.[0]?.name, "only.webp");

  // Whitespace-only text alongside an image still behaves as image-only paste.
  prevented = false;
  const whitespaceText = handleComposerPasteEvent(
    {
      clipboardData: makeClipboardData({
        images: [{ name: "ws.png", type: "image/png" }],
        text: "   \n  ",
      }),
      preventDefault: () => {
        prevented = true;
      },
    },
    (files) => {
      attached.push([...files]);
    },
  );
  assert.equal(whitespaceText.hasText, false);
  assert.equal(whitespaceText.prevented, true);
  assert.equal(prevented, true);

  // Text-only paste leaves default browser paste completely untouched.
  prevented = false;
  const attachedBefore = attached.length;
  const textOnly = handleComposerPasteEvent(
    {
      clipboardData: makeClipboardData({ text: "plain pasted text" }),
      preventDefault: () => {
        prevented = true;
      },
    },
    (files) => {
      attached.push([...files]);
    },
  );
  assert.equal(textOnly.images.length, 0);
  assert.equal(textOnly.prevented, false);
  assert.equal(prevented, false);
  assert.equal(attached.length, attachedBefore);
});

test("pastedImageFiles falls back to clipboardData.files when items list has no images", () => {
  const png = new File(["x"], "fallback.png", { type: "image/png" });
  const transfer = {
    items: [],
    files: [png],
    getData: () => "",
  } as unknown as DataTransfer;
  const extracted = extractClipboardPaste(transfer);
  assert.equal(pastedImageFiles(transfer).length, 1);
  assert.equal(extracted.images[0]?.name, "fallback.png");
});

test("inline code CSS wraps cleanly adjacent to CJK punctuation without horizontal overflow", () => {
  const markdownCss = fs.readFileSync(
    path.join(stylesDir, "components/10-markdown.css"),
    "utf8",
  );
  const transcriptCss = fs.readFileSync(
    path.join(stylesDir, "components/05-transcript.css"),
    "utf8",
  );

  const mdCodeRule = markdownCss.match(/\.md-code\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(mdCodeRule, /max-width:\s*100%/);
  assert.match(mdCodeRule, /overflow-wrap:\s*anywhere/);
  assert.match(mdCodeRule, /word-break:\s*break-word/);
  assert.match(mdCodeRule, /box-decoration-break:\s*clone/);

  const mdRule = markdownCss.match(/^\.md\s*\{[^}]*\}/m)?.[0] ?? "";
  assert.match(mdRule, /max-width:\s*100%/);
  assert.match(mdRule, /overflow-wrap:\s*anywhere/);

  const userContentRule = transcriptCss.match(/\.user-content\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(userContentRule, /overflow-wrap:\s*anywhere/);
  assert.match(userContentRule, /min-width:\s*0/);

  const agentContentRule = transcriptCss.match(/\.agent-message__content\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(agentContentRule, /overflow-wrap:\s*anywhere/);
  assert.match(agentContentRule, /max-width:\s*100%/);

  // Also ensure bundled CSS loads cleanly with all rules present.
  const allCss = loadCss("components/10-markdown.css", "components/05-transcript.css");
  assert.ok(allCss.includes("box-decoration-break: clone"));
});
