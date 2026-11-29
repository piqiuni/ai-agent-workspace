import type { HostRecommendation } from './api';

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
