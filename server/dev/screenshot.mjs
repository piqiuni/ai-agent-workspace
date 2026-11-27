// Visual check helper: signs in, opens the console, captures desktop/mobile.
import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";

const BASE = process.env.SHOT_BASE || "http://127.0.0.1:8770";
const USER = process.env.SHOT_USER || "admin";
const PASS = process.env.SHOT_PASS || "test-admin-pass-123";
const OUT = process.env.SHOT_OUT || path.resolve("artifacts");
const SHOT_SESSION = process.env.SHOT_SESSION || "";
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors = [];

async function capture(name, viewport) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`[${name}] ${message.text()}`);
  });
  page.on("pageerror", (error) => errors.push(`[${name}] pageerror: ${error.message}`));
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  try {
    await page.waitForSelector(".login-view, button.session-row", { timeout: 90_000 });
  } catch {
    /* capture whatever rendered */
  }
  const loginField = page.locator("input:not([type=password])").first();
  if (await loginField.count()) {
    await loginField.fill(USER);
    await page.locator("input[type=password]").first().fill(PASS);
    await page.locator("form button[type=submit], button[type=submit]").first().click();
    await page.waitForTimeout(2500);
    const state = await page.evaluate(() => ({
      hasLogin: Boolean(document.querySelector(".login-view")),
      error: document.querySelector(".field-error")?.textContent ?? "",
      rows: document.querySelectorAll("button.session-row").length,
      username: document.querySelector('input[name="username"]')?.value ?? "",
    }));
    console.log(`${name} after login: ${JSON.stringify(state)}`);
  }
  if (viewport.width < 640) {
    await page.evaluate(() => {
      document.querySelector('[aria-label="Open session list"]')?.click?.();
    });
    await page.waitForTimeout(600);
  }
  try {
    await page.waitForFunction(
      () => document.querySelectorAll("button.session-row").length > 0,
      null,
      { timeout: 90000 },
    );
  } catch {
    /* no sessions: capture the empty state */
  }
  await page.evaluate((needle) => {
    const rows = Array.from(document.querySelectorAll("button.session-row"));
    const wanted = needle
      ? rows.find((row) => String(row.getAttribute("title") || "").includes(needle))
      : rows[0];
    (wanted ?? rows[0])?.click?.();
  }, SHOT_SESSION);
  await page.waitForTimeout(20000);
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false });
  console.log(`${name}: ${path.join(OUT, `${name}.png`)}`);
  await context.close();
}

await capture("desktop", { width: 1440, height: 900 });
await capture("mobile", { width: 390, height: 844 });
await browser.close();

if (errors.length) {
  console.log("console errors:\n" + errors.join("\n"));
  process.exitCode = 2;
} else {
  console.log("console: clean");
}
