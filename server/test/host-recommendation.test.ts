import assert from "node:assert/strict";
import test from "node:test";

type TelemetryStatus = "fresh" | "stale" | "unsupported" | "offline" | "error";

function telemetry(
  status: TelemetryStatus,
  {
    sampledAt,
    expiresAt,
    cpuPercent,
    memoryPercent,
    diskPercent,
    error,
  }: {
    sampledAt: number | null;
    expiresAt: number | null;
    cpuPercent: number | null;
    memoryPercent: number | null;
    diskPercent: number | null;
    error?: string | null;
  },
) {
  return {
    status,
    sampledAt,
    expiresAt,
    cpuPercent,
    load1: null,
    cpuCount: null,
    memory:
      memoryPercent === null
        ? null
        : { usedBytes: memoryPercent, totalBytes: 100, percent: memoryPercent },
    disk:
      diskPercent === null
        ? null
        : { mount: "~", usedBytes: diskPercent, totalBytes: 100, percent: diskPercent },
    gpu: null,
    error: error ?? null,
  };
}

const NOW = 1_000_000;

test("fresh local/SSH/Agent hosts rank by headroom", async () => {
  const { rankHostRecommendations } = await import("../src/hostRecommendation.js");
  const candidates = [
    { id: "alpha", name: "Alpha SSH", kind: "ssh", enabled: true, status: "online" },
    { id: "beta", name: "Beta Local", kind: "local", enabled: true, status: "online" },
    { id: "agent", name: "Agent Linux", kind: "agent", enabled: true, status: "online" },
    { id: "gamma", name: "Gamma WS", kind: "ws", enabled: true, status: "online" },
    { id: "delta", name: "Delta Disabled", kind: "ssh", enabled: false, status: "disabled" },
  ];
  const telemetryByHostId = new Map([
    [
      "alpha",
      telemetry("fresh", {
        sampledAt: NOW - 2_000,
        expiresAt: NOW + 13_000,
        cpuPercent: 50,
        memoryPercent: 40,
        diskPercent: 30,
      }),
    ],
    [
      "beta",
      telemetry("fresh", {
        sampledAt: NOW - 1_000,
        expiresAt: NOW + 14_000,
        cpuPercent: 10,
        memoryPercent: 20,
        diskPercent: 10,
      }),
    ],
    [
      "agent",
      telemetry("fresh", {
        sampledAt: NOW - 3_000,
        expiresAt: NOW + 12_000,
        cpuPercent: 30,
        memoryPercent: 20,
        diskPercent: 10,
      }),
    ],
  ]);

  const result = rankHostRecommendations(candidates, telemetryByHostId, NOW);
  assert.equal(result.generatedAt, NOW);
  assert.deepEqual(
    result.recommendations.map((entry) => [entry.hostId, entry.rank, entry.score]),
    [
      ["beta", 1, 87],
      ["agent", 2, 77],
      ["alpha", 3, 57],
    ],
  );
  assert.deepEqual(result.recommendations[0].reasons, ["best_headroom", "fresh_telemetry"]);
  assert.equal(result.recommendations[0].telemetry.fresh, true);
  assert.equal(result.recommendations[0].telemetry.ageMs, 1_000);
  assert.equal(result.recommendations[1].kind, "agent");
  assert.equal(result.recommendations[1].telemetry.fresh, true);
  assert.equal(result.recommendations[1].signals.memoryPercent, 20);
  assert.equal(result.recommendations[2].signals.memoryPercent, 40);

  const ws = result.excluded.find((entry) => entry.hostId === "gamma");
  assert.equal(ws?.code, "unsupported");
  assert.equal(ws?.detail, "resource telemetry is not available for this Host type");
  assert.equal(ws?.telemetry, null);
  const disabled = result.excluded.find((entry) => entry.hostId === "delta");
  assert.equal(disabled?.code, "disabled");
  assert.equal(disabled?.detail, "host is disabled");
  assert.equal(disabled?.telemetry, null);
});

test("stale, offline and error telemetry are excluded from ranking", async () => {
  const { rankHostRecommendations } = await import("../src/hostRecommendation.js");
  const metrics = {
    cpuPercent: 1,
    memoryPercent: 1,
    diskPercent: 1,
  };
  const result = rankHostRecommendations(
    [
      { id: "stale", name: "Stale", kind: "ssh", enabled: true, status: "online" },
      { id: "offline", name: "Offline", kind: "ssh", enabled: true, status: "offline" },
      { id: "error", name: "Error", kind: "local", enabled: true, status: "online" },
    ],
    new Map([
      [
        "stale",
        telemetry("stale", {
          sampledAt: NOW - 60_000,
          expiresAt: NOW + 15_000,
          ...metrics,
          error: "ssh probe timed out",
        }),
      ],
      [
        "offline",
        telemetry("offline", {
          sampledAt: null,
          expiresAt: null,
          ...metrics,
          error: "ssh host unreachable",
        }),
      ],
      [
        "error",
        telemetry("error", {
          sampledAt: NOW - 5_000,
          expiresAt: NOW + 10_000,
          ...metrics,
          error: "remote telemetry command failed",
        }),
      ],
    ]),
    NOW,
  );

  assert.equal(result.recommendations.length, 0);
  assert.deepEqual(
    result.excluded.map((entry) => [entry.hostId, entry.code, entry.telemetry?.fresh]),
    [
      ["stale", "stale", false],
      ["offline", "offline", false],
      ["error", "error", false],
    ],
  );
  assert.equal(
    result.excluded.find((entry) => entry.hostId === "stale")?.detail,
    "ssh probe timed out",
  );
});

test("a fresh status with an expired sample is stale", async () => {
  const { rankHostRecommendations } = await import("../src/hostRecommendation.js");
  const result = rankHostRecommendations(
    [{ id: "expired", name: "Expired", kind: "ssh", enabled: true, status: "online" }],
    new Map([
      [
        "expired",
        telemetry("fresh", {
          sampledAt: NOW - 30_000,
          expiresAt: NOW - 15_000,
          cpuPercent: 1,
          memoryPercent: 1,
          diskPercent: 1,
        }),
      ],
    ]),
    NOW,
  );

  assert.equal(result.recommendations.length, 0);
  assert.equal(result.excluded[0].code, "stale");
  assert.equal(result.excluded[0].detail, "telemetry sample expired");
  assert.equal(result.excluded[0].telemetry?.fresh, false);
  assert.equal(result.excluded[0].telemetry?.ageMs, 30_000);
});

test("unsupported telemetry and a missing sample never rank", async () => {
  const { rankHostRecommendations } = await import("../src/hostRecommendation.js");
  const result = rankHostRecommendations(
    [
      { id: "unsupported", name: "Other Linux", kind: "ssh", enabled: true, status: "online" },
      { id: "missing", name: "Missing", kind: "local", enabled: true, status: "unknown" },
    ],
    new Map([
      [
        "unsupported",
        telemetry("unsupported", {
          sampledAt: NOW - 1_000,
          expiresAt: NOW + 14_000,
          cpuPercent: null,
          memoryPercent: null,
          diskPercent: null,
          error: "resource telemetry is not implemented for Darwin",
        }),
      ],
    ]),
    NOW,
  );

  assert.equal(result.recommendations.length, 0);
  assert.equal(result.excluded[0].code, "unsupported");
  assert.equal(result.excluded[0].detail, "resource telemetry is not implemented for Darwin");
  assert.equal(result.excluded[1].code, "error");
  assert.equal(result.excluded[1].detail, "telemetry is unavailable");
});

test("unknown CPU renormalizes memory and disk weights", async () => {
  const { rankHostRecommendations } = await import("../src/hostRecommendation.js");
  const result = rankHostRecommendations(
    [{ id: "win", name: "Windows Local", kind: "local", enabled: true, status: "online" }],
    new Map([
      [
        "win",
        telemetry("fresh", {
          sampledAt: NOW - 1_000,
          expiresAt: NOW + 14_000,
          cpuPercent: null,
          memoryPercent: 50,
          diskPercent: 20,
        }),
      ],
    ]),
    NOW,
  );

  assert.equal(result.recommendations[0].score, 62);
  assert.deepEqual(result.recommendations[0].reasons, [
    "best_headroom",
    "fresh_telemetry",
    "cpu_unknown",
  ]);
  assert.equal(result.recommendations[0].signals.cpuPercent, null);
});

test("Hosts without resource signals rank last with a null score", async () => {
  const { rankHostRecommendations } = await import("../src/hostRecommendation.js");
  const result = rankHostRecommendations(
    [
      { id: "unknown", name: "Unknown", kind: "ssh", enabled: true, status: "online" },
      { id: "known", name: "Known", kind: "ssh", enabled: true, status: "online" },
    ],
    new Map([
      [
        "unknown",
        telemetry("fresh", {
          sampledAt: NOW - 1_000,
          expiresAt: NOW + 14_000,
          cpuPercent: null,
          memoryPercent: null,
          diskPercent: null,
        }),
      ],
      [
        "known",
        telemetry("fresh", {
          sampledAt: NOW - 1_000,
          expiresAt: NOW + 14_000,
          cpuPercent: 90,
          memoryPercent: 90,
          diskPercent: 90,
        }),
      ],
    ]),
    NOW,
  );

  assert.deepEqual(
    result.recommendations.map((entry) => [entry.hostId, entry.rank, entry.score]),
    [
      ["known", 1, 10],
      ["unknown", 2, null],
    ],
  );
});

test("equal scores use a deterministic name and Host ID order", async () => {
  const { rankHostRecommendations } = await import("../src/hostRecommendation.js");
  const equal = (id: string) =>
    telemetry("fresh", {
      sampledAt: NOW - 1_000,
      expiresAt: NOW + 14_000,
      cpuPercent: 50,
      memoryPercent: 50,
      diskPercent: 50,
    });
  const result = rankHostRecommendations(
    [
      { id: "b", name: "Same", kind: "ssh", enabled: true, status: "online" },
      { id: "a2", name: "Same", kind: "ssh", enabled: true, status: "online" },
      { id: "a1", name: "Same", kind: "local", enabled: true, status: "online" },
    ],
    new Map([
      ["b", equal("b")],
      ["a2", equal("a2")],
      ["a1", equal("a1")],
    ]),
    NOW,
  );

  assert.deepEqual(
    result.recommendations.map((entry) => entry.hostId),
    ["a1", "a2", "b"],
  );
});
