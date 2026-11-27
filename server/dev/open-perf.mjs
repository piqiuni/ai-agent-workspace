// Measures how long "Opening session" lasts for the first session in the rail.
import { chromium } from "playwright-core";

const BASE = process.env.SHOT_BASE || "https://codex.hmilab.site";
const USER = process.env.SHOT_USER || "admin";
const PASS = process.env.SHOT_PASS || "";

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto(BASE, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".login-view, button.session-row", { timeout: 60_000 });

const login = page.locator("input:not([type=password])").first();
if (await login.count()) {
  await login.fill(USER);
  await page.locator("input[type=password]").first().fill(PASS);
  await page.locator('button[type=submit]').first().click();
}

await page.waitForFunction(() => document.querySelectorAll("button.session-row").length > 0, null, {
  timeout: 90_000,
});
const started = Date.now();
await page.evaluate(() => document.querySelector("button.session-row")?.click?.());

let headerAt = null;
let bodyAt = null;
for (let tick = 0; tick < 400; tick += 1) {
  const state = await page.evaluate(() => ({
    header: Boolean(document.querySelector(".session-title")),
    turns: document.querySelectorAll(".transcript-body .turn").length,
    spinner: Boolean(document.querySelector(".session-loading")),
  }));
  if (state.header && headerAt === null) headerAt = Date.now() - started;
  if (state.turns > 0 && bodyAt === null) bodyAt = Date.now() - started;
  if (bodyAt !== null) break;
  await page.waitForTimeout(100);
}

console.log(
  JSON.stringify({ headerMs: headerAt, firstTurnMs: bodyAt, viewport: "1440x900" }),
);
await browser.close();
