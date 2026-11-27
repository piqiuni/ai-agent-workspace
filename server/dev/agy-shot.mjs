import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";

const BASE = process.env.AGY_BASE || "https://codex.hmilab.site";
const COOKIE =
  process.env.AGY_COOKIE ||
  "eyJ1aWQiOiI3NmVkODc2NS0wODRmLTQyNDQtOGU0NS0yOTdlOTNjMmQ2MjYiLCJleHAiOjE3OTY4MzI0ODIxNTR9.eoFSQoDBtLvOOHYSocHpQ_3J8IPioH31lY54X5shBfY";
const CONVERSATION = process.env.AGY_CONVERSATION || "e163e957-3339-4481-a60f-5330e1135cae";
const OUT = process.env.AGY_OUT || path.resolve("artifacts");
const SEND = process.env.AGY_SEND !== "0";
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors = [];

async function prepare(viewport) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  await context.addCookies([
    { name: "ch_session", value: COOKIE, domain: "codex.hmilab.site", path: "/" },
  ]);
  const page = await context.newPage();
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".console", { timeout: 60_000 });
  if (viewport.width < 640) {
    await page.locator(".mobile-menu").first().click();
    await page.waitForTimeout(400);
  }
  return { context, page };
}

async function openConversation(page) {
  const drawer = page.locator(".rail--drawer");
  const hasDrawer = (await drawer.count()) > 0;
  const scopeSelector = hasDrawer ? ".rail--drawer" : ".rail";
  const scope = hasDrawer ? drawer : page.locator(".rail");
  const tab = scope.locator('button.provider-tab', { hasText: "AGY" }).first();
  await tab.click();
  await page.waitForFunction(
    (selector) => document.querySelectorAll(`${selector} button.agy-row`).length > 0,
    scopeSelector,
    { timeout: 40_000 },
  );
  await page.evaluate(({ selector, conversation }) => {
    const rows = Array.from(document.querySelectorAll(`${selector} button.agy-row`));
    const row =
      rows.find((entry) => String(entry.getAttribute("title") || "").includes(conversation)) ??
      rows.find((entry) => String(entry.getAttribute("title") || "") === "hi") ??
      rows[0];
    row?.click?.();
  }, { selector: scopeSelector, conversation: CONVERSATION });
  await page.waitForSelector(".item-row--user, .item-row--agent", { timeout: 45_000 });
  await page.waitForTimeout(1200);
}

{
  const { context, page } = await prepare({ width: 1440, height: 900 });
  await openConversation(page);
  await page.screenshot({ path: path.join(OUT, "agy-desktop.png") });
  const items = await page.evaluate(() => ({
    users: document.querySelectorAll(".item-row--user").length,
    agents: document.querySelectorAll(".item-row--agent").length,
    activity: document.querySelectorAll(".activity-fold").length,
    provider: document.querySelector(".provider-badge")?.textContent ?? "",
  }));
  console.log("desktop", JSON.stringify(items));

  if (SEND) {
    await page.locator(".composer-input").fill("Reply with exactly: browser agy ok");
    await page.locator('button[aria-label="Send message"]').click();
    await page.waitForTimeout(900);
    await page.screenshot({ path: path.join(OUT, "agy-streaming.png") });
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll(".item-row--agent")).some((entry) =>
          String(entry.textContent || "").includes("browser agy ok"),
        ),
      null,
      { timeout: 60_000 },
    );
    await page.waitForTimeout(1200);
    await page.screenshot({ path: path.join(OUT, "agy-sent.png") });
    const reply = await page.evaluate(() =>
      Array.from(document.querySelectorAll(".item-row--agent"))
        .map((entry) => String(entry.textContent || "").trim())
        .filter(Boolean)
        .at(-1),
    );
    console.log("reply", JSON.stringify(reply));
  }
  await context.close();
}

{
  const { context, page } = await prepare({ width: 390, height: 844 });
  await openConversation(page);
  await page.screenshot({ path: path.join(OUT, "agy-mobile.png") });
  await context.close();
}

await browser.close();
if (errors.length) {
  console.log("console errors:\n" + errors.join("\n"));
  process.exitCode = 2;
} else {
  console.log("console: clean");
}
