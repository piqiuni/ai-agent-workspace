import type { MobileAuthContext } from "../protocol/types.js";

export const MOBILE_SERVICES_MAX_ITEMS = 64;
export const MOBILE_SERVICES_MAX_CONTROL_BYTES = 64 * 1024;

export const MOBILE_SERVICE_STATES = [
  "available",
  "confirmation-required",
  "host-offline",
  "permission-denied",
] as const;
export type MobileServiceState = (typeof MOBILE_SERVICE_STATES)[number];

export const MOBILE_SERVICE_HOST_AVAILABILITIES = [
  "reachable",
  "offline",
  "unknown",
] as const;
export type MobileServiceHostAvailability =
  (typeof MOBILE_SERVICE_HOST_AVAILABILITIES)[number];

/**
 * Sanitized, read-only mobile projection of Gateway-tracked local services.
 * Service tokens, public URLs, hostLabels, SSH targets, credentials, and raw
 * filesystem paths are intentionally excluded.
 */
export interface MobileServiceSummary {
  readonly id: string;
  readonly label: string;
  readonly hostId: string;
  readonly hostName: string;
  readonly hostAvailability: MobileServiceHostAvailability;
  readonly port: number;
  readonly canOpen: boolean;
  readonly state: MobileServiceState;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
}

export interface MobileServicesListResult {
  readonly services: readonly MobileServiceSummary[];
  readonly totalCount: number;
  readonly truncated: boolean;
}

export interface MobileServicesReadModel {
  listServices(
    auth: MobileAuthContext,
    signal?: AbortSignal,
  ): Promise<MobileServicesListResult>;
}
