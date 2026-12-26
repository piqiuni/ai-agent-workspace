import type { HostConfig } from "../db.js";
import { enabledHostProviders } from "../hostProviderEnablement.js";
import {
  projectHostConnectivity,
  type HostConnectivityProjection,
} from "../hostReachability.js";
import { latestProviderProbe } from "../provider-probe.js";
import { peekHostTelemetry } from "../telemetry.js";
import { isRecentHostReachable } from "../workspaceAutoVerify.js";

export interface EffectiveHostStatusProjection extends HostConnectivityProjection {
  status: string;
}

export function resolveEffectiveHostStatus(
  userId: string,
  hostId: string,
  config: HostConfig,
  connectionStatus: string,
  errorKind: string | null,
): EffectiveHostStatusProjection {
  const providers = enabledHostProviders(config);
  const providerProbes = providers.map((provider) =>
    latestProviderProbe(userId, hostId, provider),
  );
  const connectivity = projectHostConnectivity({
    kind: config.kind,
    enabled: config.enabled,
    providers,
    connectionStatus,
    errorKind,
    telemetry: peekHostTelemetry(userId, hostId),
    providerProbes,
  });
  const recentlyReachable =
    config.kind === "ssh" &&
    connectionStatus !== "offline" &&
    connectionStatus !== "auth-required" &&
    isRecentHostReachable(userId, hostId);
  const hostReachable = connectivity.hostReachable || recentlyReachable;
  const status =
    connectionStatus === "unknown" && hostReachable
      ? "online"
      : connectionStatus;
  return {
    status,
    hostReachable,
    cliStatus: connectivity.cliStatus,
  };
}
