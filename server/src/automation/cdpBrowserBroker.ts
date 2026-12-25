import { WebSocket } from "ws";
import {
  assertLoopbackCdpEndpoint,
  assertSafeNavigationUrl,
  redactAutomationText,
  sanitizeUrlForDisplay,
} from "./policy.js";
import {
  AutomationError,
  DEFAULT_TIMEOUT_MS,
  MAX_AX_DEPTH,
  MAX_AX_NODES,
  MAX_CDP_RESPONSE_BYTES,
  MAX_CDP_TABS,
  MAX_SCREENSHOT_BASE64_CHARS,
  MAX_SCREENSHOT_BYTES,
  MAX_SNAPSHOT_TEXT_CHARS,
  type BrowserTabSnapshot,
  type BrowserTabSummary,
  type ScreenshotPayload,
} from "./types.js";

export interface CdpRawTarget {
  id?: unknown;
  title?: unknown;
  url?: unknown;
  type?: unknown;
  webSocketDebuggerUrl?: unknown;
  attached?: unknown;
}

export interface CdpTransport {
  listTargets(endpoint: URL, timeoutMs: number): Promise<CdpRawTarget[]>;
  sendCommand(
    wsUrl: URL,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>>;
}

function detectScreenshotMime(data: Buffer): "image/png" | "image/jpeg" | null {
  if (data.byteLength < 8) return null;
  if (
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return "image/png";
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "image/jpeg";
  }
  return null;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new AutomationError(502, "cdp_response_too_large", "CDP response exceeded size limit");
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new AutomationError(502, "cdp_response_too_large", "CDP response exceeded size limit");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

export function createDefaultCdpTransport(): CdpTransport {
  return {
    async listTargets(endpoint: URL, timeoutMs: number): Promise<CdpRawTarget[]> {
      const safeEndpoint = assertLoopbackCdpEndpoint(endpoint.toString(), ["http:", "https:"]);
      const listUrl = new URL("/json/list", safeEndpoint.origin);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(listUrl, {
          method: "GET",
          redirect: "error",
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new AutomationError(502, "cdp_http_error", `CDP endpoint returned HTTP ${response.status}`);
        }
        const raw = await readBoundedText(response, MAX_CDP_RESPONSE_BYTES);
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) {
          throw new AutomationError(502, "cdp_invalid_response", "CDP /json/list did not return an array");
        }
        return parsed.filter((item): item is CdpRawTarget => Boolean(item && typeof item === "object"));
      } catch (error) {
        if (error instanceof AutomationError) throw error;
        throw new AutomationError(
          503,
          "cdp_unavailable",
          error instanceof Error && error.name === "AbortError"
            ? "CDP loopback endpoint timed out"
            : "CDP loopback endpoint is unreachable",
        );
      } finally {
        clearTimeout(timer);
      }
    },

    async sendCommand(
      wsUrl: URL,
      method: string,
      params: Record<string, unknown>,
      timeoutMs: number,
    ): Promise<Record<string, unknown>> {
      const safeWs = assertLoopbackCdpEndpoint(wsUrl.toString(), ["ws:", "wss:"]);
      return new Promise((resolve, reject) => {
        let settled = false;
        const ws = new WebSocket(safeWs.toString(), {
          handshakeTimeout: timeoutMs,
          maxPayload: MAX_SCREENSHOT_BYTES * 2 + 128 * 1024,
        });
        const finish = (err: Error | null, result?: Record<string, unknown>) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            ws.close();
          } catch {
            // ignore close failures
          }
          if (err) reject(err);
          else resolve(result ?? {});
        };
        const timer = setTimeout(() => {
          finish(new AutomationError(504, "cdp_ws_timeout", `CDP command ${method} timed out`));
        }, timeoutMs);

        ws.once("open", () => {
          ws.send(JSON.stringify({ id: 1, method, params }));
        });
        ws.on("message", (data) => {
          try {
            const msg = JSON.parse(data.toString("utf8")) as {
              id?: number;
              result?: Record<string, unknown>;
              error?: { message?: string };
            };
            if (msg.id !== 1) return;
            if (msg.error) {
              finish(
                new AutomationError(
                  502,
                  "cdp_command_error",
                  redactAutomationText(msg.error.message ?? `CDP ${method} failed`, 200),
                ),
              );
              return;
            }
            finish(null, msg.result ?? {});
          } catch {
            finish(new AutomationError(502, "cdp_invalid_frame", "CDP returned malformed JSON"));
          }
        });
        ws.once("error", () => {
          finish(new AutomationError(503, "cdp_ws_error", "CDP WebSocket connection failed"));
        });
        ws.once("close", () => {
          finish(new AutomationError(503, "cdp_ws_closed", "CDP WebSocket closed before response"));
        });
      });
    },
  };
}

interface RawAxNode {
  nodeId?: unknown;
  parentId?: unknown;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  ignored?: unknown;
  properties?: Array<{ name?: unknown; value?: { value?: unknown } }>;
}

function formatBoundedAxTree(nodes: readonly RawAxNode[]): {
  text: string;
  nodeCount: number;
  truncated: boolean;
} {
  const byId = new Map<string, RawAxNode>();
  const childrenByParent = new Map<string, RawAxNode[]>();
  const roots: RawAxNode[] = [];

  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const id = typeof node.nodeId === "string" ? node.nodeId : "";
    if (id) byId.set(id, node);
  }
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const parentId = typeof node.parentId === "string" ? node.parentId : "";
    if (parentId && byId.has(parentId)) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(node);
      childrenByParent.set(parentId, list);
    } else {
      roots.push(node);
    }
  }

  const lines: string[] = [];
  let emitted = 0;
  let truncated = false;
  let charTotal = 0;

  const isPasswordNode = (node: RawAxNode): boolean => {
    const role = String(node.role?.value ?? "").toLowerCase();
    if (role.includes("password")) return true;
    return (node.properties ?? []).some(
      (p) =>
        String(p?.name ?? "").toLowerCase() === "inputtype" &&
        String(p?.value?.value ?? "").toLowerCase() === "password",
    );
  };

  const visit = (node: RawAxNode, depth: number): void => {
    if (truncated) return;
    if (depth > MAX_AX_DEPTH || emitted >= MAX_AX_NODES) {
      truncated = true;
      return;
    }
    const id = typeof node.nodeId === "string" ? node.nodeId : "";
    if (!node.ignored) {
      const role = redactAutomationText(String(node.role?.value ?? "node"), 40);
      const name = redactAutomationText(String(node.name?.value ?? ""), 120);
      const hasPassword = isPasswordNode(node);
      const rawVal = hasPassword ? "[REDACTED]" : String(node.value?.value ?? "");
      const value = hasPassword ? "[REDACTED]" : redactAutomationText(rawVal, 120);
      const parts = [role];
      if (name) parts.push(`"${name}"`);
      if (value) parts.push(`=${value}`);
      const line = `${"  ".repeat(depth)}- ${parts.join(" ")}`;
      if (charTotal + line.length + 1 > MAX_SNAPSHOT_TEXT_CHARS) {
        truncated = true;
        return;
      }
      lines.push(line);
      charTotal += line.length + 1;
      emitted += 1;
    }
    for (const child of childrenByParent.get(id) ?? []) {
      visit(child, node.ignored ? depth : depth + 1);
      if (truncated) return;
    }
  };

  for (const root of roots) {
    visit(root, 0);
    if (truncated) break;
  }

  return {
    text: redactAutomationText(lines.join("\n"), MAX_SNAPSHOT_TEXT_CHARS),
    nodeCount: emitted,
    truncated,
  };
}

function sanitizeTarget(raw: CdpRawTarget): BrowserTabSummary | null {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id || id.length > 128) return null;
  const type = typeof raw.type === "string" ? raw.type.trim().slice(0, 32) : "page";
  return {
    id,
    title: redactAutomationText(typeof raw.title === "string" ? raw.title : "Untitled", 180),
    url: sanitizeUrlForDisplay(typeof raw.url === "string" ? raw.url : ""),
    type,
    attached: Boolean(raw.attached),
  };
}

export class CdpBrowserBroker {
  private readonly transport: CdpTransport;
  private readonly timeoutMs: number;

  constructor(options: { transport?: CdpTransport; timeoutMs?: number } = {}) {
    this.transport = options.transport ?? createDefaultCdpTransport();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async listTabs(cdpEndpoint: string): Promise<BrowserTabSummary[]> {
    const endpoint = assertLoopbackCdpEndpoint(cdpEndpoint, ["http:", "https:"]);
    const rawTargets = await this.transport.listTargets(endpoint, this.timeoutMs);
    const tabs: BrowserTabSummary[] = [];
    for (const raw of rawTargets) {
      const tab = sanitizeTarget(raw);
      if (!tab || tab.type !== "page") continue;
      tabs.push(tab);
      if (tabs.length >= MAX_CDP_TABS) break;
    }
    return tabs;
  }

  private async resolveTargetWs(cdpEndpoint: string, tabId: string): Promise<{ tab: BrowserTabSummary; wsUrl: URL }> {
    const endpoint = assertLoopbackCdpEndpoint(cdpEndpoint, ["http:", "https:"]);
    const rawTargets = await this.transport.listTargets(endpoint, this.timeoutMs);
    const match = rawTargets.find((item) => typeof item.id === "string" && item.id.trim() === tabId);
    if (!match) {
      throw new AutomationError(404, "cdp_tab_not_found", `Browser tab "${tabId}" was not found`);
    }
    const rawWs = typeof match.webSocketDebuggerUrl === "string" ? match.webSocketDebuggerUrl.trim() : "";
    if (!rawWs) {
      throw new AutomationError(409, "cdp_tab_no_ws", "Target browser tab does not expose a WebSocket debugger URL");
    }
    // Re-validate every target WS URL so a spoofed /json/list cannot pivot off-loopback.
    const wsUrl = assertLoopbackCdpEndpoint(rawWs, ["ws:", "wss:"]);
    const tab = sanitizeTarget(match)!;
    return { tab, wsUrl };
  }

  async captureTabSnapshot(
    cdpEndpoint: string,
    tabId: string,
    options: { includeScreenshot?: boolean } = {},
  ): Promise<BrowserTabSnapshot> {
    const { tab, wsUrl } = await this.resolveTargetWs(cdpEndpoint, tabId);
    const axResult = await this.transport.sendCommand(
      wsUrl,
      "Accessibility.getFullAXTree",
      { depth: MAX_AX_DEPTH },
      this.timeoutMs,
    );
    const nodes = Array.isArray(axResult.nodes) ? (axResult.nodes as RawAxNode[]) : [];
    const formatted = formatBoundedAxTree(nodes);

    let screenshot: ScreenshotPayload | null = null;
    if (options.includeScreenshot) {
      const shotResult = await this.transport.sendCommand(
        wsUrl,
        "Page.captureScreenshot",
        { format: "png", fromSurface: true },
        this.timeoutMs,
      );
      const rawBase64 = typeof shotResult.data === "string" ? shotResult.data.trim() : "";
      if (rawBase64 && rawBase64.length <= MAX_SCREENSHOT_BASE64_CHARS) {
        const buffer = Buffer.from(rawBase64, "base64");
        const mime = detectScreenshotMime(buffer);
        if (mime && buffer.byteLength > 0 && buffer.byteLength <= MAX_SCREENSHOT_BYTES) {
          screenshot = { mime, base64: rawBase64, bytes: buffer.byteLength };
        }
      }
    }

    return {
      id: tab.id,
      title: tab.title,
      url: tab.url,
      axText: formatted.text,
      nodeCount: formatted.nodeCount,
      truncated: formatted.truncated,
      screenshot,
    };
  }

  async navigateTab(
    cdpEndpoint: string,
    tabId: string,
    targetUrl: string,
    allowedUrlHosts: readonly string[],
  ): Promise<{ tabId: string; url: string }> {
    const safeUrl = assertSafeNavigationUrl(targetUrl, allowedUrlHosts);
    const { wsUrl } = await this.resolveTargetWs(cdpEndpoint, tabId);
    await this.transport.sendCommand(
      wsUrl,
      "Page.navigate",
      { url: safeUrl.toString() },
      this.timeoutMs,
    );
    return { tabId, url: sanitizeUrlForDisplay(safeUrl.toString()) };
  }
}
