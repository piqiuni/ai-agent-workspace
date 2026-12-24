import {
  readPluginEnablement,
  type PluginEnablementPreferences,
} from "../../plugins/control.js";
import {
  discoverLocalPlugins,
  type DiscoverLocalPluginsOptions,
} from "../../plugins/manifestDiscovery.js";
import type { PluginsDiscoveryResponse } from "../../plugins/types.js";
import { MobileProtocolError } from "../protocol/errors.js";
import type { MobileAuthContext } from "../protocol/types.js";
import { projectMobileTemplates } from "./projection.js";
import type {
  MobileTemplatesListResult,
  MobileTemplatesReadModel,
} from "./types.js";

export interface GatewayMobileTemplatesReadModelOptions {
  readonly discoverOptions?: DiscoverLocalPluginsOptions;
  readonly discoverPlugins?: (
    options?: DiscoverLocalPluginsOptions,
  ) => PluginsDiscoveryResponse | Promise<PluginsDiscoveryResponse>;
  readonly readEnablement?: (
    userId: string,
  ) => PluginEnablementPreferences | Promise<PluginEnablementPreferences>;
  readonly now?: () => number;
}

export class GatewayMobileTemplatesReadModel implements MobileTemplatesReadModel {
  private readonly discoverOptions?: DiscoverLocalPluginsOptions;
  private readonly discoverPlugins: (
    options?: DiscoverLocalPluginsOptions,
  ) => PluginsDiscoveryResponse | Promise<PluginsDiscoveryResponse>;
  private readonly readEnablement: (
    userId: string,
  ) => PluginEnablementPreferences | Promise<PluginEnablementPreferences>;
  private readonly now: () => number;

  constructor(options: GatewayMobileTemplatesReadModelOptions = {}) {
    this.discoverOptions = options.discoverOptions;
    this.discoverPlugins = options.discoverPlugins ?? discoverLocalPlugins;
    this.readEnablement = options.readEnablement ?? readPluginEnablement;
    this.now = options.now ?? Date.now;
  }

  async listTemplates(
    auth: MobileAuthContext,
    signal?: AbortSignal,
  ): Promise<MobileTemplatesListResult> {
    assertAuth(auth, signal);
    authorizeTemplatesRead(auth, this.now());
    try {
      assertNotAborted(signal);
      const discovery = await this.discoverPlugins(this.discoverOptions);
      assertNotAborted(signal);
      const enablement = await this.readEnablement(auth.userId);
      assertNotAborted(signal);
      if (!discovery || !Array.isArray(discovery.plugins)) {
        throw templatesUnavailable();
      }
      const preferences =
        enablement &&
        typeof enablement === "object" &&
        enablement.preferences &&
        typeof enablement.preferences === "object" &&
        !Array.isArray(enablement.preferences)
          ? enablement.preferences
          : {};
      const result = projectMobileTemplates(discovery.plugins, preferences);
      assertNotAborted(signal);
      return result;
    } catch (error) {
      if (error instanceof MobileProtocolError) throw error;
      assertNotAborted(signal);
      throw templatesUnavailable();
    }
  }
}

function assertAuth(auth: MobileAuthContext, signal?: AbortSignal): void {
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

function assertNotAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof MobileProtocolError) throw signal.reason;
  throw deadlineExceeded();
}

function authorizeTemplatesRead(auth: MobileAuthContext, now: number): void {
  if (!auth.grants.includes("templates.read")) forbidden();
  if (
    typeof auth.gatewayId !== "string" ||
    auth.gatewayId.length === 0 ||
    auth.gatewayId.trim() !== auth.gatewayId
  ) {
    forbidden();
  }
  const gatewayId = auth.gatewayId;
  const allowed = (auth.grantScopes ?? []).some(
    (scope) =>
      scope.capability === "templates.read" &&
      scope.resource.kind === "gateway" &&
      scope.resource.id === gatewayId &&
      (scope.constraints.expiresAt === undefined || scope.constraints.expiresAt > now),
  );
  if (!allowed) forbidden();
}

function forbidden(): never {
  throw new MobileProtocolError({
    code: "forbidden",
    messageKey: "mobile.error.templates_permission_denied",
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

function templatesUnavailable(): MobileProtocolError {
  return new MobileProtocolError({
    code: "internal_error",
    messageKey: "mobile.error.templates_unavailable",
    safeToRetrySameOperation: false,
  });
}
