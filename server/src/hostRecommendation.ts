import type {
  HostKind,
  HostRecommendation,
  HostRecommendationExclusion,
  HostRecommendationReason,
  HostRecommendationSignals,
  HostRecommendationStatus,
  HostRecommendationTelemetry,
  HostRecommendations,
} from "./contracts.js";
import type { HostTelemetry } from "./telemetry.js";

export interface RecommendationCandidate {
  id: string;
  name: string;
  kind: HostKind;
  enabled: boolean;
  status: HostRecommendationStatus;
}

const CPU_PRESSURE_PERCENT = 80;
const MEMORY_PRESSURE_PERCENT = 85;
const DISK_PRESSURE_PERCENT = 90;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function freshness(telemetry: HostTelemetry, now: number): HostRecommendationTelemetry {
  const ageMs =
    telemetry.sampledAt === null ? null : Math.max(0, now - telemetry.sampledAt);
  // A stale timestamp wins over an optimistic status: a sample that has already
  // expired must never be presented as healthy headroom.
  const fresh =
    telemetry.status === "fresh" &&
    telemetry.sampledAt !== null &&
    (telemetry.expiresAt ?? 0) > now;
  return {
    status: telemetry.status,
    fresh,
    sampledAt: telemetry.sampledAt,
    expiresAt: telemetry.expiresAt,
    ageMs,
  };
}

function headroomScore(signals: HostRecommendationSignals): number | null {
  const weighted: Array<{ percent: number; weight: number }> = [];
  if (signals.cpuPercent !== null) {
    weighted.push({ percent: clampPercent(signals.cpuPercent), weight: 0.5 });
  }
  if (signals.memoryPercent !== null) {
    weighted.push({ percent: clampPercent(signals.memoryPercent), weight: signals.cpuPercent === null ? 0.6 : 0.3 });
  }
  if (signals.diskPercent !== null) {
    weighted.push({ percent: clampPercent(signals.diskPercent), weight: signals.cpuPercent === null ? 0.4 : 0.2 });
  }
  if (weighted.length === 0) return null;
  const totalWeight = weighted.reduce((sum, entry) => sum + entry.weight, 0);
  const utilization =
    weighted.reduce((sum, entry) => sum + entry.percent * entry.weight, 0) / totalWeight;
  return round1(Math.min(100, Math.max(0, 100 - utilization)));
}

function reasonsFor(
  signals: HostRecommendationSignals,
  rank: number,
): HostRecommendationReason[] {
  const reasons: HostRecommendationReason[] = [];
  if (rank === 1) reasons.push("best_headroom");
  reasons.push("fresh_telemetry");
  if (signals.cpuPercent === null) reasons.push("cpu_unknown");
  if (signals.cpuPercent !== null && signals.cpuPercent >= CPU_PRESSURE_PERCENT) {
    reasons.push("cpu_pressure");
  }
  if (signals.memoryPercent !== null && signals.memoryPercent >= MEMORY_PRESSURE_PERCENT) {
    reasons.push("memory_pressure");
  }
  if (signals.diskPercent !== null && signals.diskPercent >= DISK_PRESSURE_PERCENT) {
    reasons.push("disk_pressure");
  }
  return reasons;
}

function compareRank(a: HostRecommendation, b: HostRecommendation): number {
  // Unknown headroom sorts after measured Hosts; equal scores use stable
  // identifiers so the answer does not depend on database insertion order.
  if (a.score !== b.score) {
    if (a.score === null) return 1;
    if (b.score === null) return -1;
    return b.score - a.score;
  }
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.hostId < b.hostId ? -1 : 1;
}

/**
 * Pure ranking step for `GET /api/hosts/recommendation`.
 *
 * Only enabled local/SSH/Agent Hosts with a fresh, unexpired telemetry sample
 * are candidates. Disabled, unsupported, stale, offline and error Hosts are
 * returned under `excluded` with a stable code, so a stale sample can never be
 * mistaken for a healthy machine.
 */
export function rankHostRecommendations(
  candidates: RecommendationCandidate[],
  telemetryByHostId: Map<string, HostTelemetry>,
  now: number,
): HostRecommendations {
  const recommendations: HostRecommendation[] = [];
  const excluded: HostRecommendationExclusion[] = [];

  for (const candidate of candidates) {
    if (!candidate.enabled) {
      excluded.push({
        hostId: candidate.id,
        name: candidate.name,
        kind: candidate.kind,
        status: candidate.status,
        code: "disabled",
        detail: "host is disabled",
        telemetry: null,
      });
      continue;
    }
    if (
      candidate.kind !== "local" &&
      candidate.kind !== "ssh" &&
      candidate.kind !== "agent"
    ) {
      excluded.push({
        hostId: candidate.id,
        name: candidate.name,
        kind: candidate.kind,
        status: candidate.status,
        code: "unsupported",
        detail: "resource telemetry is not available for this Host type",
        telemetry: null,
      });
      continue;
    }

    const telemetry = telemetryByHostId.get(candidate.id);
    if (!telemetry) {
      excluded.push({
        hostId: candidate.id,
        name: candidate.name,
        kind: candidate.kind,
        status: candidate.status,
        code: "error",
        detail: "telemetry is unavailable",
        telemetry: null,
      });
      continue;
    }

    const reported = freshness(telemetry, now);
    if (!reported.fresh) {
      const code =
        telemetry.status === "fresh" ? "stale" : telemetry.status;
      excluded.push({
        hostId: candidate.id,
        name: candidate.name,
        kind: candidate.kind,
        status: candidate.status,
        code,
        detail:
          telemetry.error ??
          (code === "stale" ? "telemetry sample expired" : `telemetry is ${telemetry.status}`),
        telemetry: reported,
      });
      continue;
    }

    const signals: HostRecommendationSignals = {
      cpuPercent: telemetry.cpuPercent,
      memoryPercent: telemetry.memory?.percent ?? null,
      diskPercent: telemetry.disk?.percent ?? null,
    };
    recommendations.push({
      hostId: candidate.id,
      name: candidate.name,
      kind: candidate.kind,
      status: candidate.status,
      rank: 0,
      score: headroomScore(signals),
      reasons: [],
      signals,
      telemetry: reported,
    });
  }

  recommendations.sort(compareRank);
  recommendations.forEach((recommendation, index) => {
    recommendation.rank = index + 1;
    recommendation.reasons = reasonsFor(recommendation.signals, recommendation.rank);
  });

  return { generatedAt: now, recommendations, excluded };
}
