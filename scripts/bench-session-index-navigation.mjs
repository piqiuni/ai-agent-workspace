#!/usr/bin/env node
// Reproducible session-index cache benchmark. This measures the index snapshot
// path, not a full browser frame or a real SSH Host.
import {
  SESSION_INDEX_FRESH_MS,
  readSessionIndexCache,
  writeSessionIndexCache,
} from "../web/src/lib/sessionIndexCache.ts";
import { percentile } from "../web/src/lib/sessionNavigationPerf.ts";
import { buildSessionIndex } from "../web/src/views/console/useSessionIndex.ts";

const HOSTS = 6;
const SESSIONS = 6_000;
const COLD_RUNS = 12;
const HOT_RUNS = 200;
const filters = {
  hostFilter: "all",
  search: "",
  archivedView: false,
  providerFilter: "all",
  statusFilter: "all",
  projectFilter: "all",
};
const filterKey = JSON.stringify(["all", "", false, "all", "all", "all"]);
const hosts = Array.from({ length: HOSTS }, (_, index) => ({
  id: `bench-host-${index}`,
  name: `Bench Host ${index}`,
  kind: "local",
  status: "online",
  lastSeenAt: null,
  error: null,
  serverVersion: null,
  enabled: true,
}));
const now = Date.now();
const sessions = Array.from({ length: SESSIONS }, (_, index) => ({
  id: `bench-session-${index}`,
  hostId: hosts[index % HOSTS].id,
  title: `Bench session ${index}`,
  cwd: `/work/bench-${index % HOSTS}`,
  nativeProjectId: null,
  projectId: null,
  source: null,
  updatedAt: now - index * 1_000,
  createdAt: now - 86_400_000,
  status: "idle",
  model: "bench-model",
  reasoningEffort: null,
  preview: null,
  liveOwner: null,
  ownership: "unknown",
}));

const cold = [];
let built = null;
for (let run = 0; run < COLD_RUNS; run += 1) {
  const started = performance.now();
  built = buildSessionIndex(
    hosts,
    new Map(),
    { sessions, nextCursor: null, warnings: [] },
    false,
  );
  cold.push(performance.now() - started);
}

writeSessionIndexCache(
  "bench-user",
  filterKey,
  {
    sessionsByHost: built.sessionsByHost,
    knownSessionsByHost: built.sessionsByHost,
    warnings: built.warnings,
  },
);

const hot = [];
for (let run = 0; run < HOT_RUNS; run += 1) {
  const started = performance.now();
  const snapshot = readSessionIndexCache("bench-user", filterKey);
  if (!snapshot) throw new Error("cache unexpectedly empty");
  hot.push(performance.now() - started);
}

const stale = readSessionIndexCache(
  "bench-user",
  filterKey,
  Date.now() + SESSION_INDEX_FRESH_MS + 1,
);
if (!stale?.stale) throw new Error("expected a stale cache snapshot");

const summary = {
  hosts: HOSTS,
  sessions: SESSIONS,
  cold: {
    runs: COLD_RUNS,
    p50: percentile(cold, 0.5),
    p95: percentile(cold, 0.95),
  },
  hot: {
    runs: HOT_RUNS,
    p50: percentile(hot, 0.5),
    p95: percentile(hot, 0.95),
  },
  staleMarked: stale.stale,
  cacheRows: stale.sessionsByHost.get("bench-host-0")?.length ?? 0,
};

console.log(JSON.stringify(summary, null, 2));
