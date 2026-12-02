import type { Host, HostProviderCapability, HostRecommendation } from './api';

/**
 * A Host may appear in the recommendation feed while its Provider CLI is not
 * installed, or after it dropped offline. Neither state has usable headroom,
 * so both the score and the "Recommended" banner stay hidden.
 */
export function recommendationEligible(
  host: Host,
  descriptor: HostProviderCapability | undefined,
): boolean {
  if (host.enabled === false) return false;
  if (
    host.status === 'offline' ||
    host.status === 'auth-required' ||
    host.status === 'disabled'
  ) {
    return false;
  }
  const runtime = descriptor?.runtimeStatus;
  if (runtime === 'offline' || runtime === 'auth-required') {
    return false;
  }
  return (
    descriptor?.availability !== 'missing' &&
    descriptor?.probe?.availability !== 'missing'
  );
}

export function recommendationForHost(
  recommendations: HostRecommendation[],
  hostId: string,
): HostRecommendation | null {
  return recommendations.find((entry) => entry.hostId === hostId) ?? null;
}

export function recommendationScoreLabel(recommendation: HostRecommendation | null): string {
  if (recommendation?.score === null || recommendation?.score === undefined) return '';
  return ` · ${recommendation.score} headroom`;
}

export function recommendationBanner(
  top: HostRecommendation | null,
  selectedHostId: string,
): string | null {
  if (!top || top.hostId !== selectedHostId) return null;
  return `Recommended for available headroom (${top.score ?? 'unrated'}); you can choose another Host.`;
}
