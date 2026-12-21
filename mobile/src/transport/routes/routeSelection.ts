import type { MobileRouteDescriptor } from '../../security/contracts';
import type { RouteHealth, RoutePolicy } from './types';

function canonicalRoutePart(value: string | number): string {
  return encodeURIComponent(String(value));
}

export function mobileRouteKey(route: MobileRouteDescriptor): string {
  if (route.kind === 'relay') {
    return [
      'relay',
      canonicalRoutePart(route.origin),
      canonicalRoutePart(route.routeId),
    ].join(':');
  }
  return [
    'ssh',
    canonicalRoutePart(route.username),
    canonicalRoutePart(route.host),
    canonicalRoutePart(route.port),
    canonicalRoutePart(route.hostKeyFingerprint),
    canonicalRoutePart(route.mobileProtocolPort),
  ].join(':');
}

export const routeKeyFor = mobileRouteKey;

export function validateRoutePolicy(policy: RoutePolicy): RoutePolicy {
  const preferredKinds = policy?.preferredKinds;
  if (
    !Array.isArray(preferredKinds) ||
    preferredKinds.length === 0 ||
    preferredKinds.some((kind) => kind !== 'ssh' && kind !== 'relay') ||
    new Set(preferredKinds).size !== preferredKinds.length ||
    typeof policy.allowAutomaticFallback !== 'boolean' ||
    !Number.isSafeInteger(policy.failureCooldownMs) ||
    policy.failureCooldownMs < 0
  ) {
    throw new TypeError('invalid_route_policy');
  }
  return Object.freeze({
    preferredKinds: Object.freeze([...preferredKinds]),
    allowAutomaticFallback: policy.allowAutomaticFallback,
    failureCooldownMs: policy.failureCooldownMs,
  });
}

export function normalizeConfiguredRoutes(
  routes: readonly MobileRouteDescriptor[],
): readonly { readonly routeKey: string; readonly route: MobileRouteDescriptor }[] {
  if (!Array.isArray(routes) || routes.length === 0) {
    throw new TypeError('invalid_route_set');
  }
  const seen = new Set<string>();
  const normalized = routes.map((route) => {
    if (!route || typeof route !== 'object' || (route.kind !== 'relay' && route.kind !== 'ssh')) {
      throw new TypeError('invalid_route_descriptor');
    }
    const routeKey = mobileRouteKey(route);
    if (seen.has(routeKey)) throw new TypeError('duplicate_route');
    seen.add(routeKey);
    return Object.freeze({ routeKey, route: Object.freeze({ ...route }) });
  });
  return Object.freeze(normalized);
}

export function initialRouteHealth(
  routes: readonly { readonly routeKey: string; readonly route: MobileRouteDescriptor }[],
): RouteHealth[] {
  return routes.map(({ routeKey, route }) =>
    Object.freeze({
      routeKey,
      kind: route.kind,
      status: 'unknown' as const,
      consecutiveFailures: 0,
      lastFailureCode: null,
      lastCheckedAt: null,
      retryAt: null,
    }),
  );
}

export function orderRouteCandidates(input: {
  readonly routes: readonly { readonly routeKey: string; readonly route: MobileRouteDescriptor }[];
  readonly health: readonly RouteHealth[];
  readonly policy: RoutePolicy;
  readonly manualRouteKey: string | null;
  readonly now: number;
}): readonly { readonly routeKey: string; readonly route: MobileRouteDescriptor }[] {
  const kindRank = new Map<MobileRouteKindLike, number>(
    input.policy.preferredKinds.map((kind, index) => [kind, index]),
  );
  const healthByKey = new Map(input.health.map((entry) => [entry.routeKey, entry]));
  const routeOrder = new Map(input.routes.map((entry, index) => [entry.routeKey, index]));

  return [...input.routes].sort((left, right) => {
    if (left.routeKey === input.manualRouteKey) return -1;
    if (right.routeKey === input.manualRouteKey) return 1;

    const leftHealth = healthByKey.get(left.routeKey);
    const rightHealth = healthByKey.get(right.routeKey);
    const leftCooling = Boolean(
      leftHealth?.status === 'unhealthy' &&
        leftHealth.retryAt !== null &&
        leftHealth.retryAt > input.now,
    );
    const rightCooling = Boolean(
      rightHealth?.status === 'unhealthy' &&
        rightHealth.retryAt !== null &&
        rightHealth.retryAt > input.now,
    );
    if (leftCooling !== rightCooling) return leftCooling ? 1 : -1;

    const leftRank = kindRank.get(left.route.kind);
    const rightRank = kindRank.get(right.route.kind);
    if (leftRank !== rightRank) {
      return (leftRank ?? input.policy.preferredKinds.length) -
        (rightRank ?? input.policy.preferredKinds.length);
    }
    return (routeOrder.get(left.routeKey) ?? 0) - (routeOrder.get(right.routeKey) ?? 0);
  });
}

type MobileRouteKindLike = 'ssh' | 'relay';
