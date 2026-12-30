import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import type { Request, RequestHandler, Response } from "express";

export const DEFAULT_SLOW_REQUEST_MS = 500;
const SLOW_LOG_RATE_LIMIT_MS = 5_000;
const MAX_TRACKED_ROUTES = 128;

export interface SlowRouteSummary {
  method: string;
  route: string;
  count: number;
  maxMs: number;
  lastMs: number;
  lastStatus: number;
  lastAt: number;
}

export interface RuntimeMetricsSnapshot {
  eventLoopDelayMs: { p50: number; p95: number; p99: number; max: number };
  memory: { rss: number; heapUsed: number; heapTotal: number; external: number };
  inFlightHttp: number;
  activeSseStreams: number;
  slowRequestThresholdMs: number;
  slowRequestsTotal: number;
  recentSlowRoutes: SlowRouteSummary[];
}

interface SlowRouteBucket {
  summary: SlowRouteSummary;
  lastLoggedAt: number;
  suppressedCount: number;
}

let loopHistogram: IntervalHistogram | null = null;
let metricsTimer: NodeJS.Timeout | null = null;
let inFlightHttp = 0;
let activeSseStreams = 0;
let slowRequestsTotal = 0;
const slowRoutes = new Map<string, SlowRouteBucket>();

export function resolveSlowRequestThresholdMs(explicit?: number): number {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 0) {
    return Math.trunc(explicit);
  }
  const raw = process.env.SOVREL_SLOW_REQUEST_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.trunc(parsed);
  }
  return DEFAULT_SLOW_REQUEST_MS;
}

function nsToMs(ns: number): number {
  if (!Number.isFinite(ns) || ns <= 0) return 0;
  return Number((ns / 1_000_000).toFixed(2));
}

function resolveRouteTemplate(req: Request): string {
  const route = req.route as { path?: unknown } | undefined;
  if (route && route.path !== undefined) {
    const base = typeof req.baseUrl === "string" ? req.baseUrl : "";
    const leaf = typeof route.path === "string" ? route.path : String(route.path);
    const combined = `${base}${leaf}`.replace(/\/+/g, "/");
    return (combined || "/").slice(0, 120);
  }
  return "unmatched";
}

function writeStructuredLog(payload: Record<string, unknown>): void {
  try {
    process.stderr.write(`${JSON.stringify(payload)}\n`);
  } catch {
    /* diagnostics are best-effort */
  }
}

export function startRuntimeMetrics(options: { logIntervalMs?: number } = {}): void {
  if (!loopHistogram) {
    loopHistogram = monitorEventLoopDelay({ resolution: 20 });
    loopHistogram.enable();
  }
  if (!metricsTimer && (options.logIntervalMs ?? 0) > 0) {
    metricsTimer = setInterval(() => {
      const snap = getRuntimeMetricsSnapshot();
      if (snap.eventLoopDelayMs.p99 >= 100 || snap.slowRequestsTotal > 0) {
        writeStructuredLog({
          event: "runtime_metrics",
          eventLoopDelayMs: snap.eventLoopDelayMs,
          inFlightHttp: snap.inFlightHttp,
          activeSseStreams: snap.activeSseStreams,
          rss: snap.memory.rss,
          heapUsed: snap.memory.heapUsed,
          slowRequestsTotal: snap.slowRequestsTotal,
        });
      }
    }, options.logIntervalMs);
    metricsTimer.unref?.();
  }
}

export function stopRuntimeMetrics(): void {
  if (metricsTimer) {
    clearInterval(metricsTimer);
    metricsTimer = null;
  }
  if (loopHistogram) {
    loopHistogram.disable();
    loopHistogram = null;
  }
}

export function resetRuntimeMetricsForTest(): void {
  inFlightHttp = 0;
  activeSseStreams = 0;
  slowRequestsTotal = 0;
  slowRoutes.clear();
  loopHistogram?.reset();
}

/** Idempotent SSE lifecycle tracker for runtime diagnostics. */
export function trackSseStream(): () => void {
  activeSseStreams += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeSseStreams = Math.max(0, activeSseStreams - 1);
  };
}

/**
 * Times requests and emits strictly redacted `slow_request` JSON lines.
 * Never logs raw query strings, Authorization headers, cookies, bodies, or path params.
 */
export function runtimeMetricsMiddleware(options: {
  thresholdMs?: number;
  logFn?: (payload: Record<string, unknown>) => void;
  now?: () => number;
  rateLimitMs?: number;
} = {}): RequestHandler {
  const thresholdMs = resolveSlowRequestThresholdMs(options.thresholdMs);
  const log = options.logFn ?? writeStructuredLog;
  const nowFn = options.now ?? (() => Date.now());
  const rateLimitMs = options.rateLimitMs ?? SLOW_LOG_RATE_LIMIT_MS;

  return (req: Request, res: Response, next) => {
    inFlightHttp += 1;
    const startNs = process.hrtime.bigint();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      inFlightHttp = Math.max(0, inFlightHttp - 1);
      const contentType = String(res.getHeader("content-type") ?? "").toLowerCase();
      if (contentType.includes("text/event-stream") || res.statusCode === 101) return;
      const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1_000_000).toFixed(1));
      if (durationMs < thresholdMs) return;

      const method = String(req.method || "GET").slice(0, 12).toUpperCase();
      const route = resolveRouteTemplate(req);
      const statusCode = res.statusCode || 0;
      const now = nowFn();
      slowRequestsTotal += 1;
      const key = `${method} ${route}`;
      let bucket = slowRoutes.get(key);
      if (!bucket) {
        if (slowRoutes.size >= MAX_TRACKED_ROUTES) {
          const oldestKey = slowRoutes.keys().next().value;
          if (oldestKey !== undefined) slowRoutes.delete(oldestKey);
        }
        bucket = {
          summary: {
            method,
            route,
            count: 0,
            maxMs: 0,
            lastMs: 0,
            lastStatus: statusCode,
            lastAt: now,
          },
          lastLoggedAt: 0,
          suppressedCount: 0,
        };
      } else {
        slowRoutes.delete(key);
      }
      bucket.summary.count += 1;
      bucket.summary.maxMs = Math.max(bucket.summary.maxMs, durationMs);
      bucket.summary.lastMs = durationMs;
      bucket.summary.lastStatus = statusCode;
      bucket.summary.lastAt = now;
      slowRoutes.set(key, bucket);

      if (bucket.lastLoggedAt === 0 || now - bucket.lastLoggedAt >= rateLimitMs) {
        const suppressed = bucket.suppressedCount;
        bucket.suppressedCount = 0;
        bucket.lastLoggedAt = now;
        log({
          event: "slow_request",
          method,
          route,
          statusCode,
          durationMs,
          slowType: statusCode >= 500 ? "error_slow" : "latency",
          ...(suppressed > 0 ? { suppressedCount: suppressed } : {}),
        });
      } else {
        bucket.suppressedCount += 1;
      }
    };

    res.once("finish", finish);
    res.once("close", finish);
    next();
  };
}

export function getRuntimeMetricsSnapshot(thresholdMs?: number): RuntimeMetricsSnapshot {
  const mem = process.memoryUsage();
  const delayStats = loopHistogram
    ? {
        p50: nsToMs(loopHistogram.percentile(50)),
        p95: nsToMs(loopHistogram.percentile(95)),
        p99: nsToMs(loopHistogram.percentile(99)),
        max: nsToMs(loopHistogram.max),
      }
    : { p50: 0, p95: 0, p99: 0, max: 0 };
  const recentSlowRoutes = [...slowRoutes.values()]
    .map((bucket) => ({ ...bucket.summary }))
    .sort((a, b) => b.maxMs - a.maxMs || b.count - a.count)
    .slice(0, 20);
  return {
    eventLoopDelayMs: delayStats,
    memory: {
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal,
      external: mem.external,
    },
    inFlightHttp,
    activeSseStreams,
    slowRequestThresholdMs: resolveSlowRequestThresholdMs(thresholdMs),
    slowRequestsTotal,
    recentSlowRoutes,
  };
}
