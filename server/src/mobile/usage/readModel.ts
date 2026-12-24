import { buildUsageOverviewAsync } from "../../usage/aggregation.js";
import { settlePendingUsageNotifications } from "../../usage/sync.js";
import type {
  UsageOverviewResponse,
  UsageProviderId,
  UsageTimeZone,
} from "../../usage/types.js";
import { MobileProtocolError } from "../protocol/errors.js";
import type { MobileAuthContext } from "../protocol/types.js";
import { projectMobileUsageOverview } from "./projection.js";
import type { MobileUsageOverview, MobileUsageRange } from "./types.js";

export interface MobileUsageOverviewQuery {
  readonly range: MobileUsageRange;
  readonly hostId?: string | null;
  readonly provider?: UsageProviderId | null;
  readonly model?: string | null;
  readonly timezone?: UsageTimeZone;
}

export type MobileUsageOverviewBuilder = (
  userId: string,
  query: MobileUsageOverviewQuery,
  now: number,
) => Promise<UsageOverviewResponse>;

export interface MobileUsageReadRequest {
  readonly range: MobileUsageRange;
}

export interface MobileUsageReadModel {
  readOverview(
    auth: MobileAuthContext,
    input: MobileUsageReadRequest,
    signal: AbortSignal,
  ): Promise<MobileUsageOverview>;
}

export interface GatewayMobileUsageReadModelOptions {
  readonly buildOverview?: MobileUsageOverviewBuilder;
  readonly now?: () => number;
  readonly settlePendingNotifications?: (userId: string) => Promise<void> | void;
}

const DEFAULT_TIMEZONE: UsageTimeZone = Object.freeze({
  offsetMinutes: 0,
  tzName: null,
});

export class GatewayMobileUsageReadModel implements MobileUsageReadModel {
  private readonly buildOverview: MobileUsageOverviewBuilder;
  private readonly now: () => number;
  private readonly settle: (userId: string) => Promise<void> | void;

  constructor(options: GatewayMobileUsageReadModelOptions = {}) {
    this.buildOverview = options.buildOverview ?? buildUsageOverviewAsync;
    this.now = options.now ?? Date.now;
    this.settle = options.settlePendingNotifications ?? settlePendingUsageNotifications;
  }

  async readOverview(
    auth: MobileAuthContext,
    input: MobileUsageReadRequest,
    signal: AbortSignal,
  ): Promise<MobileUsageOverview> {
    assertAuth(auth, signal);
    authorizeUsageRead(auth, this.now());
    try {
      assertNotAborted(signal);
      await this.settle(auth.userId);
      assertNotAborted(signal);
      const now = Math.trunc(this.now());
      const overview = await this.buildOverview(
        auth.userId,
        {
          range: input.range,
          hostId: null,
          provider: null,
          model: null,
          timezone: DEFAULT_TIMEZONE,
        },
        now,
      );
      assertNotAborted(signal);
      if (!overview || overview.range !== input.range) throw usageUnavailable();
      return projectMobileUsageOverview(overview);
    } catch (error) {
      if (error instanceof MobileProtocolError) throw error;
      if (signal.aborted) throw deadlineExceeded();
      throw usageUnavailable();
    }
  }
}

function assertAuth(auth: MobileAuthContext, signal: AbortSignal): void {
  if (
    !auth ||
    typeof auth.userId !== "string" ||
    auth.userId.length === 0 ||
    typeof auth.deviceId !== "string" ||
    auth.deviceId.length === 0
  ) {
    throw new MobileProtocolError({
      code: "unauthenticated",
      messageKey: "mobile.error.unauthenticated",
      safeToRetrySameOperation: false,
    });
  }
  assertNotAborted(signal);
}

function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw deadlineExceeded();
}

function authorizeUsageRead(auth: MobileAuthContext, now: number): void {
  if (!auth.grants.includes("usage.read")) forbidden();
  const gatewayId = typeof auth.gatewayId === "string" ? auth.gatewayId.trim() : "";
  if (gatewayId.length === 0) forbidden();
  const active = (auth.grantScopes ?? []).filter(
    (scope) =>
      scope.capability === "usage.read" &&
      (scope.constraints.expiresAt === undefined || scope.constraints.expiresAt > now),
  );
  if (active.length === 0) forbidden();
  const allowed = active.some(
    (scope) =>
      (scope.resource.kind === "gateway" && scope.resource.id === gatewayId) ||
      (scope.resource.kind === "usage" && scope.resource.id.length > 0),
  );
  if (!allowed) forbidden();
}

function forbidden(): never {
  throw new MobileProtocolError({
    code: "forbidden",
    messageKey: "mobile.error.forbidden",
    safeToRetrySameOperation: false,
  });
}

function deadlineExceeded(): MobileProtocolError {
  return new MobileProtocolError({
    code: "deadline_exceeded",
    messageKey: "mobile.error.deadline_exceeded",
    safeToRetrySameOperation: true,
  });
}

function usageUnavailable(): MobileProtocolError {
  return new MobileProtocolError({
    code: "internal_error",
    messageKey: "mobile.error.usage_unavailable",
    safeToRetrySameOperation: false,
  });
}
