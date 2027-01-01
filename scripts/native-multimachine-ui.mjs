import { mkdir } from "node:fs/promises";
import path from "node:path";

import { chromium } from "playwright-core";

import {
  AcceptanceApiError,
  ACCEPTANCE_OK_PROMPT,
  normalizeText,
} from "./native-multimachine-api.mjs";
import { sanitizeDiagnosticText } from "./native-multimachine-acceptance-config.mjs";

export function buildPopoutSessionUrl(baseUrl, hostId, sessionId) {
  const url = new URL(baseUrl);
  url.searchParams.set("mode", "popout");
  url.searchParams.set("host", hostId);
  url.searchParams.set("session", sessionId);
  return url.toString();
}

async function launchBrowser(channel) {
  const candidates = channel
    ? [channel]
    : process.platform === "win32"
      ? ["msedge", null]
      : [null];
  let lastError = null;
  for (const candidate of candidates) {
    try {
      return candidate
        ? await chromium.launch({ channel: candidate, headless: true })
        : await chromium.launch({ headless: true });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("no Chromium-compatible browser is available");
}

function safeErrorMessage(error) {
  return sanitizeDiagnosticText(error?.message ?? error, { maxLength: 500 });
}

export async function runAcceptanceUi({
  baseUrl,
  hostId,
  sessionId,
  auth,
  evidenceDir,
  browserChannel = null,
  timeoutMs = 60_000,
  deps = {},
}) {
  const authMode = auth?.authMode ?? "session";
  if (authMode === "session" && (!auth?.username || !auth?.password)) {
    throw new AcceptanceApiError("Gateway browser login material is unavailable", {
      stage: "ui",
      code: "auth_material_missing",
    });
  }
  await mkdir(evidenceDir, { recursive: true });
  const browser = deps.launchBrowser
    ? await deps.launchBrowser({ channel: browserChannel })
    : await launchBrowser(browserChannel);
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  let page = null;
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    await context.addInitScript(() => {
      try {
        window.localStorage.setItem("codex.prefs.locale", "en-US");
      } catch {
        /* localStorage can be unavailable in a transient document */
      }
    });
    if (authMode === "session") {
      const login = await context.request.post(`${baseUrl}/api/auth/login`, {
        data: { username: auth.username, password: auth.password },
        timeout: 15_000,
      });
      if (!login.ok()) {
        throw new AcceptanceApiError(`browser login failed: HTTP ${login.status()}`, {
          stage: "ui",
          code: "ui_login_failed",
          status: login.status(),
        });
      }
    }
    page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on("pageerror", (error) => {
      pageErrors.push(safeErrorMessage(error));
    });
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(safeErrorMessage(message.text()));
    });
    page.on("requestfailed", (request) => {
      const failure = sanitizeDiagnosticText(request.failure()?.errorText ?? "request_failed");
      if (/ERR_ABORTED/i.test(failure)) return;
      const pathname = (() => {
        try {
          return new URL(request.url()).pathname;
        } catch {
          return "<invalid-url>";
        }
      })();
      failedRequests.push({
        method: request.method(),
        path: pathname,
        classification: failure,
      });
    });

    await page.goto(buildPopoutSessionUrl(baseUrl, hostId, sessionId), {
      waitUntil: "domcontentloaded",
      timeout: 20_000,
    });
    await page.locator(".agent-message-trigger").waitFor({ timeout: timeoutMs });
    await page.locator(".composer-zone").waitFor({ timeout: timeoutMs });

    await page.locator(".agent-message-trigger").click();
    const dialog = page.locator(".agent-message-dialog");
    await dialog.waitFor({ timeout: timeoutMs });
    await page.waitForFunction(() => {
      const selects = [...document.querySelectorAll(".agent-message-controls select")];
      return selects.length === 2 && selects[1].options.length > 0;
    }, null, { timeout: timeoutMs });
    const hostSelect = page.locator(".agent-message-controls select").nth(0);
    if ((await hostSelect.inputValue()) !== hostId) {
      await hostSelect.selectOption(hostId);
    }
    const targetSelect = page.locator(".agent-message-controls select").nth(1);
    await targetSelect.selectOption({ index: 0 });
    await page.locator(".agent-message-compose textarea").fill(ACCEPTANCE_OK_PROMPT);

    const messageResponsePromise = page.waitForResponse((response) => {
      try {
        return new URL(response.url()).pathname === "/api/agent-messages"
          && response.request().method() === "POST";
      } catch {
        return false;
      }
    }, { timeout: timeoutMs });
    await page.locator(".agent-message-send").click();
    const messageResponse = await messageResponsePromise;
    if (!messageResponse.ok()) {
      throw new AcceptanceApiError(`UI message POST returned ${messageResponse.status()}`, {
        stage: "ui-message",
        code: "ui_message_post_failed",
        status: messageResponse.status(),
      });
    }
    const messageBody = await messageResponse.json();
    const message = messageBody?.message;
    const messageId = message?.identity?.messageId ?? null;
    if (!messageId) {
      throw new AcceptanceApiError("UI message POST returned no messageId", {
        stage: "ui-message",
        code: "ui_message_id_missing",
      });
    }
    await dialog.locator('.agent-message-statuses span[data-state="completed"]').waitFor({
      timeout: timeoutMs,
    });
    await dialog.locator(".agent-message-final").waitFor({ timeout: timeoutMs });
    const dialogFinalText = normalizeText(await dialog.locator(".agent-message-final").innerText());
    if (!dialogFinalText) {
      throw new AcceptanceApiError("UI message dialog did not show final activity", {
        stage: "ui-message",
        code: "ui_final_missing",
      });
    }

    await dialog.locator(".agent-message-dialog__head .agent-message-icon-button").click();
    await page.waitForFunction((needle) => {
      return document.body.innerText.replace(/\s+/g, " ").includes(needle);
    }, dialogFinalText.slice(0, 200), { timeout: timeoutMs });
    const sessionTextConverged = await page.evaluate((needle) =>
      document.body.innerText.replace(/\s+/g, " ").includes(needle),
    dialogFinalText.slice(0, 200));
    await page.waitForFunction(() => {
      const labels = [...document.querySelectorAll(".composer-actions button")]
        .map((button) => button.getAttribute("aria-label") ?? "");
      return labels.every((label) => !/interrupt|停止|中断/i.test(label));
    }, null, { timeout: timeoutMs });
    const sessionScreenshot = path.join(evidenceDir, "session-final-1440.png");
    await page.screenshot({ path: sessionScreenshot, fullPage: true });

    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.locator(".activity-bar").waitFor({ timeout: timeoutMs });
    const directUsageNav = page.locator('[data-activity-id="usage"]').first();
    if (await directUsageNav.isVisible().catch(() => false)) {
      await directUsageNav.click();
    } else {
      await page.locator('[data-testid="activity-bar-more"]').first().click();
      const moreUsageNav = page.locator('[data-more-activity-id="usage"]').first();
      await moreUsageNav.waitFor({ timeout: timeoutMs });
      await moreUsageNav.click();
    }
    await page.locator('[data-testid="usage-analytics-view"]').waitFor({ timeout: timeoutMs });
    await page.locator('[data-testid="trusted-tps-definitions"]').waitFor({ timeout: timeoutMs });
    const trustedText = normalizeText(
      await page.locator('[data-testid="trusted-tps-definitions"]').innerText(),
    );
    const usageScreenshot = path.join(evidenceDir, "usage-tps-1440.png");
    await page.screenshot({ path: usageScreenshot, fullPage: true });
    const labelsPresent =
      trustedText.includes("Provider TPS")
      && trustedText.includes("Display TPS")
      && trustedText.includes("End-to-end TPS");
    const displayState = await page.locator('[data-testid="trusted-tps-display"]').getAttribute("data-state");
    const displayReason = await page.locator('[data-testid="trusted-tps-display"]').getAttribute("data-reason");
    const endToEndState = await page.locator('[data-testid="trusted-tps-endToEnd"]').getAttribute("data-state");
    const endToEndValue = normalizeText(
      await page.locator('[data-testid="trusted-tps-endToEnd"] .trusted-tps__value').innerText(),
    );
    const displayStateValid = ["available", "stale", "unavailable"].includes(displayState ?? "");
    const requiredMetricsAvailable = displayStateValid
      && ["available", "stale"].includes(endToEndState ?? "")
      && endToEndValue.length > 0;
    return {
      ok: labelsPresent && consoleErrors.length === 0 && pageErrors.length === 0
        && failedRequests.length === 0,
      authMode,
      messageId,
      finalText: dialogFinalText,
      finalTextBytes: Buffer.byteLength(dialogFinalText, "utf8"),
      receipt: message?.receipt?.state ?? null,
      initialSettlement: message?.settlement?.state ?? null,
      tps: {
        labelsPresent,
        available: labelsPresent && requiredMetricsAvailable,
        displayState,
        displayReason,
        endToEndState,
        endToEndValue,
        providerUnavailable: await page.locator('[data-testid="trusted-tps-provider"]').getAttribute("data-state") === "unavailable",
        text: trustedText,
      },
      sessionTextConverged,
      pageErrors,
      consoleErrors,
      failedRequests,
      screenshots: [sessionScreenshot, usageScreenshot],
    };
  } finally {
    await page?.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
  }
}
