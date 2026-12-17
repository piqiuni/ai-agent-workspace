import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createServer } from "vite";
import { chromium } from "playwright-core";

test("extension canvas copies the current AI plugin prompt without overflow", { timeout: 90_000 }, async t => {
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(process.platform === "win32" ? { channel: "msedge" } : {}),
    });
  } catch (error) {
    t.skip(`Browser unavailable: ${String(error)}`);
    return;
  }
  const server = await createServer({
    configFile: path.resolve("web/vite.config.ts"),
    server: { host: "127.0.0.1", port: 23071, open: false },
    logLevel: "error",
  });
  try {
    await server.listen();
    const address = server.httpServer!.address();
    assert.ok(address && typeof address === "object");
    const artifactDir = path.resolve(".artifacts/plugins-control");
    fs.mkdirSync(artifactDir, { recursive: true });
    const prompt = "Sovrel plugin creation prompt. schemaVersion sovrel-plugin-v3. node scripts/validate-plugin.mjs";
    for (const locale of ["en-US", "zh-CN"]) {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.addInitScript(value => localStorage.setItem("codex.prefs.locale", value), locale);
      await page.route("**/api/**", async route => {
        const pathname = new URL(route.request().url()).pathname;
        if (!pathname.startsWith("/api/")) return route.continue();
        if (pathname === "/api/plugins/control/prompt") {
          return route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({
              schemaVersion: "sovrel-plugin-creation-prompt-v1",
              prompt,
              sampleManifest: {},
              sampleValidation: { valid: true, errors: [] },
              supportedSchemas: ["sovrel-plugin-v1", "sovrel-plugin-v2", "sovrel-plugin-v3"],
            }),
          });
        }
        return route.fulfill({ contentType: "application/json", body: "{}" });
      });
      await page.goto(`http://127.0.0.1:${address.port}/test/fixtures/extensions-control.html`);
      await page.getByTestId("copy-ai-plugin-prompt").waitFor();
      await page.evaluate(
        "Object.defineProperty(navigator, 'clipboard', { configurable: true, value: " +
          "{ writeText: function (text) { window.__copiedPluginPrompt = text; } } })",
      );
      await page.waitForFunction(() => getComputedStyle(document.querySelector('.plugins-shell')!).containerName === 'plugins');
      for (const width of [360, 390, 820, 900, 1440]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.evaluate(theme => document.documentElement.dataset.theme = theme, width === 390 || width === 900 ? 'light' : 'dark');
        await page.screenshot({ path: path.join(artifactDir, `${locale}-${width}.png`), fullPage: true });
        assert.deepEqual(await page.locator('.activity-canvas-body, .plugins-shell, .plugins-tabs__group, .plugins-shell button, .plugin-manifest-card').evaluateAll(
          nodes => nodes.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.className),
        ), [], `${locale} at ${width}px`);
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
        );
      }
      await page.locator('[data-catalog-edit]').click();
      assert.equal(await page.locator('[data-testid="plugin-manifest-studio"] textarea').evaluate(
        node => node === document.activeElement && node.getBoundingClientRect().top < innerHeight,
      ), true);
      await page.getByRole('tab', { selected: true }).focus();
      await page.keyboard.press('ArrowLeft');
      assert.equal(await page.locator(':focus').getAttribute('data-extensions-tab-button'), 'plugins');
      await page.getByTestId("copy-ai-plugin-prompt").click();
      await page.getByTestId("extensions-notice").waitFor();
      assert.equal(
        await page.evaluate("window.__copiedPluginPrompt"),
        prompt,
      );
      assert.match(
        await page.getByTestId("extensions-notice").innerText(),
        locale === "en-US" ? /copied/i : /已复制/,
      );
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }
});
