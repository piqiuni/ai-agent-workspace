import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium } from "playwright-core";
import type { RailProps } from "../src/components/Rail";

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });
const { Rail } = await import("../src/components/Rail");

const here = path.dirname(fileURLToPath(import.meta.url));
const styles = ["theme.css", "components.css"]
  .map((name) => fs.readFileSync(path.join(here, "../src/styles", name), "utf8"))
  .join("\n");

function host(id: string, name: string) {
  return {
    id,
    name,
    kind: "ws",
    status: "online",
    lastSeenAt: 1,
    error: null,
    serverVersion: null,
  };
}

function session(id: string, title: string, cwd: string, updatedAt: number) {
  return {
    id,
    title,
    cwd,
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt,
    createdAt: updatedAt,
    status: "idle",
    model: null,
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: "hub-owned",
  };
}

const callbacks = {
  onSearch: () => {},
  onRetrySessions: () => {},
  onArchivedView: () => {},
  onHostFilter: () => {},
  onProviderFilter: () => {},
  onStatusFilter: () => {},
  onProjectFilter: () => {},
  onSelectSession: () => {},
  onToggleArchive: () => {},
  onNewSession: () => {},
  onOpenInbox: () => {},
  onOpenWorkspace: () => {},
  onAddHost: () => {},
  onEditHost: () => {},
  onOpenSettings: () => {},
};

function renderRail(
  hosts: ReturnType<typeof host>[],
  sessionsByHost: Map<string, ReturnType<typeof session>[]>,
  logicalProjects: unknown[] = [],
  search = "",
  selectedHostId: string | null = null,
  selectedSessionId: string | null = null,
  drawer = false,
) {
  return renderToStaticMarkup(
    createElement(Rail, {
      user: { id: "user-1", username: "layout", role: "admin" },
      hosts,
      sessionsByHost,
      loadingSessions: false,
      projectsByHost: new Map(),
      logicalProjects,
      archivedView: false,
      hostFilter: "all",
      providerFilter: "all",
      statusFilter: "all",
      projectFilter: "all",
      search,
      selectedSessionId,
      selectedHostId,
      drawer,
      unread: new Set(),
      runningStarts: new Map(),
      indexWarning: null,
      ...callbacks,
    } as RailProps),
  );
}

test("rail hierarchy and compact workbench controls hold their layout", async (context) => {
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" });
  } catch {
    context.skip("Chromium/Edge is unavailable for the workbench layout fixture");
    return;
  }

  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    const render = async (markup: string, width = 1200) => {
      await page.setViewportSize({ width, height: 900 });
      await page.setContent(`<style>${styles}</style>${markup}`);
    };

    const now = Date.now();
    const singleHost = host("host-a", "Studio host");
    const singleRail = renderRail(
      [singleHost],
      new Map([
        [
          singleHost.id,
          [
            session("one", "First task", "/work/alpha", now),
            session("two", "Second task", "/work/alpha", now - 60_000),
          ],
        ],
      ]),
    );
    await render(`<div style="width:272px">${singleRail}</div>`, 1440);

    assert.equal(await page.locator(".rail-title-count").innerText(), "2");
    assert.equal(
      await page.locator(".rail-top .icon-button").first().evaluate(
        (element) => element.getBoundingClientRect().width,
      ),
      30,
    );
    assert.equal(
      await page.locator(".rail-title").evaluate(
        (element) => getComputedStyle(element).fontSize,
      ),
      "12px",
    );
    assert.equal(await page.locator(".project-host").count(), 0);
    assert.equal(await page.locator(".session-host-label").count(), 0);
    for (const meta of await page.locator(".session-row-meta").all()) {
      const fits = await meta.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      );
      assert.equal(fits, true, "session metadata must not be clipped");
    }
    const baseRow = await page.locator(".session-row").first().boundingBox();
    assert.ok(baseRow && baseRow.height >= 42, "rail rows keep the compact two-line height");
    assert.equal(
      await page.locator(".session-title").first().evaluate(
        (element) => getComputedStyle(element).fontWeight,
      ),
      "400",
    );

    const selectedRail = renderRail(
      [singleHost],
      new Map([
        [
          singleHost.id,
          [
            session("one", "First task", "/work/alpha", now),
            session("two", "Second task", "/work/alpha", now - 60_000),
          ],
        ],
      ]),
      [],
      "",
      singleHost.id,
      "one",
    );
    await render(`<div style="width:272px">${selectedRail}</div>`, 1440);
    assert.equal(await page.locator(".rail-top .icon-button--accent").count(), 1);
    assert.deepEqual(
      await page.locator(".session-title").evaluateAll((elements) =>
        elements.map((element) => getComputedStyle(element).fontWeight),
      ),
      ["500", "400"],
    );

    const hostA = host("host-a", "Alpha");
    const hostB = host("host-b", "Beta");
    const sharedProject = {
      id: "project-1",
      name: "Shared workspace",
      workspaces: [
        { id: "ws-a", projectId: "project-1", hostId: hostA.id, cwd: "/work/shared", branch: null, kind: "checkout", parentWorkspaceId: null },
        { id: "ws-b", projectId: "project-1", hostId: hostB.id, cwd: "/work/shared", branch: null, kind: "checkout", parentWorkspaceId: null },
      ],
    };
    const multiRail = renderRail(
      [hostA, hostB],
      new Map([
        [hostA.id, [session("a-one", "Alpha task", "/work/shared/a", now)]],
        [hostB.id, [session("b-one", "Beta task", "/work/shared/b", now)]],
      ]),
      [sharedProject],
    );
    await render(`<div style="width:272px">${multiRail}</div>`, 1440);

    assert.equal(await page.locator(".project-host").innerText(), "2 hosts");
    assert.equal(await page.locator(".session-host-label").count(), 2);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    const emptyRail = renderRail([singleHost], new Map([[singleHost.id, []]]));
    await render(`<div style="width:272px">${emptyRail}</div>`, 1440);
    assert.equal(await page.locator(".rail-list .empty-state").innerText(), "No sessions");
    assert.equal(await page.locator(".rail-list .empty-state button").count(), 0);
    assert.equal(await page.locator(".rail-top .icon-button--accent").count(), 0);
    assert.equal(await page.locator(".rail-top .icon-button--solid").count(), 1);

    const searchRail = renderRail([singleHost], new Map([[singleHost.id, []]]), [], "missing");
    await render(`<div style="width:272px">${searchRail}</div>`, 1440);
    assert.equal(await page.locator(".rail-list .empty-state").innerText(), "No matching sessions");
    assert.equal(await page.locator(".rail-list .empty-state button").count(), 0);

    const drawerSearchRail = renderRail(
      [singleHost],
      new Map([[singleHost.id, []]]),
      [],
      "missing",
      null,
      null,
      true,
    );
    await render(`<div style="width:390px">${drawerSearchRail}</div>`, 390);
    assert.equal(await page.locator(".rail-list .empty-state button").innerText(), "Clear search");

    const inheritedArchive = session("child", "Inherited archive", "/work/alpha", now);
    inheritedArchive.archived = true;
    inheritedArchive.archivedBy = [
      {
        identityKey: 'conversation:v1:["codex","default","host-a","parent"]',
        providerId: "codex",
        hostId: singleHost.id,
        nativeId: "parent",
      },
    ];
    const inheritedRail = renderRail(
      [singleHost],
      new Map([[singleHost.id, [inheritedArchive]]]),
    );
    await render(`<div style="width:272px">${inheritedRail}</div>`, 1440);
    const inheritedButton = page.locator(".session-archive--inherited");
    assert.equal(await inheritedButton.count(), 1);
    assert.equal(await inheritedButton.isDisabled(), true);

    const renderHeader = (actionCount: number) => renderToStaticMarkup(
      createElement(
        "header",
        { className: "workbench-head" },
        createElement(
          "div",
          { className: "workbench-title" },
          createElement(
            "div",
            { className: "workbench-title-line" },
            createElement("span", { className: "workbench-title-text" }, "Resource baseline conversation"),
          ),
          createElement(
            "div",
            { className: "workbench-meta" },
            createElement("span", null, "Studio host"),
            createElement("span", { className: "workbench-meta-sep" }, "·"),
            createElement("span", null, "fixture-model"),
            createElement("span", { className: "workbench-meta-sep" }, "·"),
            createElement("span", null, "/work/alpha"),
          ),
        ),
        createElement(
          "div",
          { className: "workbench-actions" },
          createElement("span", { className: "session-status session-status--idle" }, "Idle"),
          ...Array.from({ length: actionCount }, (_, index) =>
            createElement("button", { className: "icon-button", title: `Action ${index}` }),
          ),
        ),
      ),
    );
    const header = renderHeader(5);

    await render(header, 390);
    assert.equal(await page.locator(".workbench-meta").evaluate((element) => getComputedStyle(element).display), "none");
    const titleBox = await page.locator(".workbench-title-text").boundingBox();
    assert.ok(titleBox && titleBox.width >= 120, "phone title must keep a readable width");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    await render(header, 360);
    const narrowTitleBox = await page.locator(".workbench-title-text").boundingBox();
    assert.ok(narrowTitleBox && narrowTitleBox.width >= 80, "narrow title must keep a readable width");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    const touchContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      const touchPage = await touchContext.newPage();
      await touchPage.setContent(
        `<meta name="viewport" content="width=device-width, initial-scale=1"><style>${styles}</style>${renderHeader(6)}`,
      );
      assert.equal(await touchPage.evaluate(() => innerWidth), 390);
      const touchMedia = await touchPage.evaluate(() => ({
        coarse: matchMedia("(pointer: coarse)").matches,
        noHover: matchMedia("(hover: none)").matches,
      }));
      assert.ok(touchMedia.coarse || touchMedia.noHover, "touch context must expose a coarse media query");

      const targets = await touchPage
        .locator(".workbench-actions .icon-button")
        .evaluateAll((elements) =>
          elements.map((element) => {
            const box = element.getBoundingClientRect();
            return { width: box.width, height: box.height };
          }),
        );
      assert.equal(targets.length, 6, "every workbench action must remain available on touch");
      for (const target of targets) {
        assert.ok(target.width >= 44 && target.height >= 44, "touch targets must be at least 44x44");
      }
      assert.equal(
        await touchPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        "390px touch header must not overflow horizontally",
      );

      const drawer = renderToStaticMarkup(
        createElement(
          "div",
          { className: "drawer-layer" },
          createElement(
            "aside",
            { className: "rail rail--drawer" },
            createElement(
              "div",
              { className: "rail-top" },
              createElement("button", { className: "icon-button", title: "Close sessions" }, "x"),
              createElement("div", { className: "rail-title" }, "Projects"),
            ),
            createElement(
              "div",
              { className: "rail-foot" },
              createElement("span", { className: "rail-user" }, "touch"),
            ),
          ),
        ),
      );
      await touchPage.setContent(`<style>${styles}</style>${drawer}`);
      const closeBox = await touchPage.locator('[title="Close sessions"]').boundingBox();
      assert.ok(closeBox && closeBox.width >= 44 && closeBox.height >= 44);
      assert.equal(
        await touchPage.locator(".rail--drawer").evaluate(
          (element) => element.getBoundingClientRect().width,
        ),
        390,
      );
      assert.equal(
        await touchPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        "390px drawer must not overflow horizontally",
      );

      const touchRail = renderToStaticMarkup(
        createElement(
          "aside",
          { className: "rail rail--drawer" },
          createElement(
            "div",
            { className: "rail-providers", role: "tablist" },
            createElement(
              "button",
              { className: "provider-tab provider-tab--active" },
              "Active",
            ),
            createElement("button", { className: "provider-tab" }, "Archived"),
          ),
          createElement(
            "div",
            { className: "rail-search" },
            createElement("input", { "aria-label": "Search sessions" }),
            createElement("button", {
              className: "icon-button rail-filter-toggle",
              title: "Session filters",
            }),
          ),
        ),
      );
      await touchPage.setContent(`<style>${styles}</style>${touchRail}`);
      const tabTargets = await touchPage
        .locator(".provider-tab")
        .evaluateAll((elements) =>
          elements.map((element) => element.getBoundingClientRect().height),
        );
      assert.deepEqual(tabTargets, [44, 44], "rail modes keep a 44px touch target");
      const searchBox = await touchPage.locator(".rail-search").boundingBox();
      const searchInput = await touchPage.locator(".rail-search input").boundingBox();
      assert.ok(searchBox && searchBox.height >= 44, "rail search keeps a touch-sized hit area");
      assert.ok(searchInput && searchInput.height >= 32, "rail search input stays readable");
      assert.equal(
        await touchPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        "390px touch rail must not overflow horizontally",
      );
    } finally {
      await touchContext.close();
    }

    await render(header, 900);
    assert.notEqual(await page.locator(".workbench-meta").evaluate((element) => getComputedStyle(element).display), "none");

    const composerMarkup = `
      <div class="composer-zone">
        <div class="composer">
          <textarea class="composer-input" rows="1"></textarea>
          <div class="composer-tools">
            <button class="icon-button" title="Attach images"></button>
            <button class="composer-chip">Default</button>
          </div>
          <div class="composer-actions">
            <button class="icon-button icon-button--accent" disabled title="Send message"></button>
          </div>
        </div>
        <div class="composer-menu composer-menu--permission" style="bottom: 54px">
          <button class="composer-menu-item">Default</button>
        </div>
      </div>`;
    await render(composerMarkup, 1440);
    const composerInput = await page.locator(".composer-input").boundingBox();
    assert.ok(composerInput && composerInput.height === 38, "desktop composer keeps one compact input row");
    assert.equal(
      await page.locator(".composer-tools .icon-button").evaluate(
        (element) => element.getBoundingClientRect().width,
      ),
      28,
    );
    assert.deepEqual(
      await page.locator(".composer-actions .icon-button--accent").evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          background: style.backgroundColor,
          width: element.getBoundingClientRect().width,
          opacity: style.opacity,
        };
      }),
      { background: "rgba(0, 0, 0, 0)", width: 32, opacity: "1" },
    );

    await render(composerMarkup, 390);
    const permissionMenu = await page.locator(".composer-menu--permission").boundingBox();
    assert.ok(permissionMenu, "permission menu must render");
    assert.ok(permissionMenu.x >= 0, "permission menu must not cross the left edge");
    assert.ok(
      permissionMenu.x + permissionMenu.width <= 390,
      "permission menu must not cross the right edge",
    );

    const inspector = `
      <aside class="artifact-panel">
        <header class="artifact-head">
          <div class="artifact-title"><span>Artifacts</span></div>
        </header>
        <div class="artifact-scroll">
          <div class="empty-state"><span>No artifacts in this session</span></div>
        </div>
      </aside>`;
    await render(inspector, 900);
    assert.equal(
      await page.locator(".artifact-title").evaluate(
        (element) => getComputedStyle(element).textTransform,
      ),
      "none",
      "inspector title uses sentence case rather than admin uppercase",
    );
    const inspectorEmpty = page.locator(".artifact-scroll .empty-state");
    assert.equal(
      await inspectorEmpty.evaluate((element) => getComputedStyle(element).textAlign),
      "left",
    );
    assert.equal(
      await inspectorEmpty.evaluate((element) => getComputedStyle(element).borderTopWidth),
      "1px",
    );

    const settingsRow = renderToStaticMarkup(
      createElement(
        "aside",
        { className: "settings-drawer" },
        createElement(
          "section",
          { className: "settings-section" },
          createElement(
            "div",
            { className: "settings-section-head" },
            createElement("h3", { className: "settings-section-title" }, "Delegations"),
            createElement("span", { className: "settings-section-count" }, "read-only"),
          ),
          createElement(
            "div",
            { className: "settings-pref-row" },
            createElement("span", { className: "settings-pref-label" }, "Execution diffs"),
            createElement("button", { className: "button button--small" }, "Review"),
          ),
        ),
      ),
    );
    await render(settingsRow, 900);
    const labelLines = await page
      .locator(".settings-pref-label")
      .evaluate((element) => element.getClientRects().length);
    assert.equal(labelLines, 1, "settings labels must stay on one line");
    const countChip = await page.locator(".settings-section-count").boundingBox();
    assert.ok(countChip && countChip.height === 16, "section status must use the compact chip");
  } finally {
    await browser.close();
  }
});
