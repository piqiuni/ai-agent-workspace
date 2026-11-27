import { chromium } from "playwright-core";
import path from "node:path";

const BASE = process.env.AGY_BASE || "https://codex.hmilab.site";
const COOKIE =
  process.env.AGY_COOKIE ||
  "eyJ1aWQiOiI3NmVkODc2NS0wODRmLTQyNDQtOGU0NS0yOTdlOTNjMmQ2MjYiLCJleHAiOjE3OTY4MzI0ODIxNTR9.eoFSQoDBtLvOOHYSocHpQ_3J8IPioH31lY54X5shBfY";

const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.addCookies([
  { name: "ch_session", value: COOKIE, domain: "codex.hmilab.site", path: "/" },
]);
const page = await context.newPage();
const errors = [];
page.on("console", (message) => {
  if (message.type() === "error") errors.push(message.text());
});
page.on("pageerror", (error) => errors.push(error.message));
await page.goto(BASE, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".console", { timeout: 60_000 });
await page.waitForSelector("button.session-row", { timeout: 60_000 });
await page.waitForTimeout(2500);
const rows = page.locator("button.session-row");
await rows.first().click();
await page.waitForSelector(".item-row--user, .item-row--agent", { timeout: 45_000 });
await page.waitForTimeout(1500);
await page.screenshot({ path: path.join("artifacts", "codex-check.png") });
console.log(
  JSON.stringify({
    provider: await page.locator(".provider-tab--active").first().textContent(),
    users: await page.locator(".item-row--user").count(),
    agents: await page.locator(".item-row--agent").count(),
    errors,
  }),
);
await browser.close();
