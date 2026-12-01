import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Inbox, Plus, SquareTerminal } from "lucide-react";
import { chromium } from "playwright-core";

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });
const { IconButton } = await import("../src/components/ui");

const here = path.dirname(fileURLToPath(import.meta.url));
const styles = ["theme.css", "components.css"]
  .map((name) => fs.readFileSync(path.join(here, "../src/styles", name), "utf8"))
  .join("\n");

test("inbox badges reserve a stable slot without covering the icon", async (context) => {
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  } catch {
    context.skip("Chromium/Edge is unavailable for the rail layout fixture");
    return;
  }

  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 260 } });
    const render = async (badge: number) => {
      const markup = renderToStaticMarkup(
        createElement(
          "aside",
          { className: "rail", style: { width: 140 } },
          createElement(
            "div",
            { className: "rail-top" },
            createElement(IconButton, { icon: SquareTerminal, label: "Workspace overview" }),
            createElement(
              "label",
              { className: "host-switch" },
              createElement("span", { className: "host-switch-label" }, "Host"),
              createElement("select", null, createElement("option", null, "All hosts")),
            ),
            createElement(IconButton, {
              icon: Inbox,
              label: `Approval inbox, ${badge} needing attention`,
              badge,
            }),
            createElement(IconButton, { icon: Plus, label: "New session" }),
          ),
        ),
      );
      await page.setContent(`<style>${styles}</style>${markup}`);
      const inbox = page.locator('[title^="Approval inbox"]');
      const badgeNode = inbox.locator(".icon-button__badge");
      return {
        inbox: await inbox.boundingBox(),
        icon: await inbox.locator("svg").boundingBox(),
        badge: await badgeNode.boundingBox(),
        badgeFits: await badgeNode.evaluate(
          (element) => element.scrollWidth <= element.clientWidth,
        ),
        next: await page.locator('[title="New session"]').boundingBox(),
      };
    };

    let stableWidth = 0;
    for (const count of [1, 2, 99]) {
      const boxes = await render(count);
      assert.ok(boxes.inbox && boxes.icon && boxes.badge && boxes.next);
      const inboxRight = boxes.inbox.x + boxes.inbox.width;
      const iconRight = boxes.icon.x + boxes.icon.width;
      const badgeRight = boxes.badge.x + boxes.badge.width;

      if (stableWidth === 0) stableWidth = boxes.inbox.width;
      assert.equal(boxes.inbox.width, stableWidth, "badge counts must share one button width");
      assert.equal(boxes.badge.width, 20, "the badge slot must not resize with its count");
      assert.equal(boxes.badgeFits, true, "the badge count must fit inside its slot");
      assert.ok(iconRight + 1 <= boxes.badge.x, "the badge must not cover the icon");
      assert.ok(badgeRight <= inboxRight - 1, "the badge must remain inset in its button");
      assert.ok(
        boxes.next.x - badgeRight >= 5,
        "the inset badge must leave clearance before the next control",
      );
    }
  } finally {
    await browser.close();
  }
});
