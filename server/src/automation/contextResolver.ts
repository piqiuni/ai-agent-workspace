import type { CdpBrowserBroker } from "./cdpBrowserBroker.js";
import type { DesktopBridge } from "./desktopBridge.js";
import { redactAutomationText } from "./policy.js";
import {
  AutomationError,
  MAX_CONTEXT_ITEMS,
  MAX_CONTEXT_TOTAL_CHARS,
  MAX_ITEM_TEXT_CHARS,
  isAutomationMentionKind,
  type AutomationMentionRequest,
  type AutomationPolicy,
  type ResolvedAutomationContextItem,
} from "./types.js";

function truncateBounded(text: string, limit: number): { text: string; truncated: boolean } {
  const redacted = redactAutomationText(text);
  if (redacted.length <= limit) return { text: redacted, truncated: false };
  return {
    text: `${redacted.slice(0, Math.max(0, limit - 1)).trimEnd()}…`,
    truncated: true,
  };
}

function errorItem(
  mention: AutomationMentionRequest,
  error: unknown,
): ResolvedAutomationContextItem {
  const token = mention.token || `@${mention.kind}${mention.targetId ? `:${mention.targetId}` : ""}`;
  const code = error instanceof AutomationError ? error.code : "automation_resolve_failed";
  const message =
    error instanceof Error
      ? redactAutomationText(error.message, 200)
      : "Failed to resolve automation context";
  return {
    ok: false,
    kind: mention.kind,
    token,
    targetId: mention.targetId ?? null,
    label: token,
    summary: message,
    text: "",
    truncated: false,
    screenshot: null,
    source: "error",
    errorCode: code,
    errorMessage: message,
  };
}

export async function resolveAutomationMentions(
  mentions: readonly AutomationMentionRequest[],
  policy: AutomationPolicy,
  deps: { broker: CdpBrowserBroker; desktop: DesktopBridge },
): Promise<ResolvedAutomationContextItem[]> {
  if (!policy.readOnlyEnabled) {
    throw new AutomationError(
      403,
      "automation_readonly_disabled",
      "Read-only automation context resolution is disabled by policy",
    );
  }
  const results: ResolvedAutomationContextItem[] = [];
  let remainingChars = MAX_CONTEXT_TOTAL_CHARS;

  for (const mention of mentions.slice(0, MAX_CONTEXT_ITEMS)) {
    if (!isAutomationMentionKind(mention.kind)) continue;
    const itemLimit = Math.max(0, Math.min(MAX_ITEM_TEXT_CHARS, remainingChars));
    const includeScreenshot = Boolean(mention.includeScreenshot && policy.allowScreenshots);
    const token =
      mention.token || `@${mention.kind}${mention.targetId ? `:${mention.targetId}` : ""}`;

    try {
      if (mention.kind === "browser") {
        const tabs = await deps.broker.listTabs(policy.cdpEndpoint);
        const lines = tabs.map((tab, i) => `${i + 1}. [${tab.id}] ${tab.title} (${tab.url})`);
        const bounded = truncateBounded(
          lines.length > 0 ? lines.join("\n") : "No open browser page tabs detected.",
          itemLimit,
        );
        remainingChars = Math.max(0, remainingChars - bounded.text.length);
        results.push({
          ok: true,
          kind: "browser",
          token,
          targetId: null,
          label: `Browser (${tabs.length} tabs)`,
          summary: `${tabs.length} open page tab(s)`,
          text: bounded.text,
          truncated: bounded.truncated,
          screenshot: null,
          source: "cdp",
          errorCode: null,
          errorMessage: null,
        });
        continue;
      }

      if (mention.kind === "tab") {
        let targetId = mention.targetId?.trim() ?? "";
        if (!targetId) {
          const tabs = await deps.broker.listTabs(policy.cdpEndpoint);
          targetId = tabs[0]?.id ?? "";
          if (!targetId) {
            throw new AutomationError(404, "cdp_tab_not_found", "No open browser tabs available");
          }
        }
        const snap = await deps.broker.captureTabSnapshot(policy.cdpEndpoint, targetId, {
          includeScreenshot,
        });
        const header = `Title: ${snap.title}\nURL: ${snap.url}\nAX nodes: ${snap.nodeCount}`;
        const bounded = truncateBounded(`${header}\n\n${snap.axText}`, itemLimit);
        remainingChars = Math.max(0, remainingChars - bounded.text.length);
        results.push({
          ok: true,
          kind: "tab",
          token,
          targetId: snap.id,
          label: snap.title || `Tab ${snap.id}`,
          summary: snap.url || `${snap.nodeCount} AX node(s)`,
          text: bounded.text,
          truncated: snap.truncated || bounded.truncated,
          screenshot: snap.screenshot,
          source: "cdp",
          errorCode: null,
          errorMessage: null,
        });
        continue;
      }

      if (mention.kind === "window") {
        let targetId = mention.targetId?.trim() ?? "";
        if (!targetId) {
          const windows = await deps.desktop.listWindows(policy.desktopBridgeMode);
          const active = windows.find((w) => w.isActive) ?? windows[0];
          targetId = active?.id ?? "active";
        }
        const snap = await deps.desktop.captureWindow(
          policy.desktopBridgeMode,
          targetId,
          includeScreenshot,
        );
        const bounded = truncateBounded(snap.text, itemLimit);
        remainingChars = Math.max(0, remainingChars - bounded.text.length);
        results.push({
          ok: true,
          kind: "window",
          token,
          targetId: snap.id,
          label: snap.title,
          summary: snap.source === "slipwing" ? "Windows UIA snapshot" : "Metadata fallback",
          text: bounded.text,
          truncated: snap.truncated || bounded.truncated,
          screenshot: snap.screenshot,
          source: snap.source === "slipwing" ? "desktop-slipwing" : "desktop-fallback",
          errorCode: null,
          errorMessage: null,
        });
        continue;
      }

      // screen
      let targetId = mention.targetId?.trim() ?? "";
      if (!targetId) {
        const screens = await deps.desktop.listScreens(policy.desktopBridgeMode);
        const primary = screens.find((s) => s.isPrimary) ?? screens[0];
        targetId = primary?.id ?? "primary";
      }
      const snap = await deps.desktop.captureScreen(
        policy.desktopBridgeMode,
        targetId,
        includeScreenshot,
      );
      const bounded = truncateBounded(snap.text, itemLimit);
      remainingChars = Math.max(0, remainingChars - bounded.text.length);
      results.push({
        ok: true,
        kind: "screen",
        token,
        targetId: snap.id,
        label: snap.title,
        summary: snap.source === "slipwing" ? "Display capture" : "Metadata fallback",
        text: bounded.text,
        truncated: snap.truncated || bounded.truncated,
        screenshot: snap.screenshot,
        source: snap.source === "slipwing" ? "desktop-slipwing" : "desktop-fallback",
        errorCode: null,
        errorMessage: null,
      });
    } catch (error) {
      results.push(errorItem(mention, error));
    }
  }

  return results;
}
