import type { MobileResourceAuthorizer } from "../identity/repository.js";
import type {
  MobileAuthContext,
  MobileAuthGrantScope,
} from "../protocol/types.js";
import { MobileProtocolError } from "../protocol/errors.js";
import type { ModelAttemptView } from "../../modelGateway/chat/types.js";

export interface MobileModelAuthorizationOptions {
  readonly gatewayId?: string;
  readonly resourceAuthorizer?: MobileResourceAuthorizer | null;
}

export interface MobileModelCatalogScope {
  readonly all: boolean;
  readonly modelKeys: ReadonlySet<string>;
}

export class MobileModelAuthorizer {
  private readonly gatewayId: string | null;
  private readonly resourceAuthorizer: MobileResourceAuthorizer | null;

  constructor(options: MobileModelAuthorizationOptions = {}) {
    this.gatewayId =
      typeof options.gatewayId === "string" && options.gatewayId.trim()
        ? options.gatewayId
        : null;
    this.resourceAuthorizer = options.resourceAuthorizer ?? null;
  }

  catalogScope(auth: MobileAuthContext, now: number): MobileModelCatalogScope {
    const scopes = this.activeScopes(auth, "models.read", now);
    if (scopes.length === 0) forbidden();
    if (this.hasGatewayScope(scopes)) {
      return { all: true, modelKeys: new Set() };
    }
    const modelKeys = new Set<string>();
    for (const scope of scopes) {
      if (
        scope.resource.kind === "model" &&
        this.ownsResource(auth.userId, scope.resource)
      ) {
        modelKeys.add(scope.resource.id);
      }
    }
    if (modelKeys.size === 0) forbidden();
    return { all: false, modelKeys };
  }

  requireAnyChatCapability(auth: MobileAuthContext, now: number): void {
    if (this.activeScopes(auth, "models.chat", now).length === 0) forbidden();
  }

  requireGatewayChat(auth: MobileAuthContext, now: number): void {
    if (!this.hasGatewayScope(this.activeScopes(auth, "models.chat", now))) {
      forbidden();
    }
  }

  authorizeSendTarget(
    auth: MobileAuthContext,
    input: {
      readonly chatId: string;
      readonly endpointId: string;
      readonly modelId: string;
    },
    now: number,
  ): void {
    const scopes = this.activeScopes(auth, "models.chat", now);
    if (scopes.length === 0) forbidden();
    if (this.hasGatewayScope(scopes)) return;
    if (
      scopes.some(
        (scope) =>
          scope.resource.kind === "conversation" &&
          scope.resource.id === input.chatId &&
          this.ownsResource(auth.userId, scope.resource),
      )
    ) {
      return;
    }
    const targetKey = modelKey(input.endpointId, input.modelId);
    if (
      scopes.some(
        (scope) =>
          scope.resource.kind === "model" &&
          scope.resource.id === targetKey &&
          this.ownsResource(auth.userId, scope.resource),
      )
    ) {
      return;
    }
    forbidden();
  }

  authorizeAttempt(
    auth: MobileAuthContext,
    chatId: string,
    attempt: Pick<ModelAttemptView, "endpointId" | "modelId">,
    now: number,
  ): void {
    const scopes = this.activeScopes(auth, "models.chat", now);
    if (scopes.length === 0) forbidden();
    if (this.hasGatewayScope(scopes)) return;
    if (
      scopes.some(
        (scope) =>
          scope.resource.kind === "conversation" &&
          scope.resource.id === chatId &&
          this.ownsResource(auth.userId, scope.resource),
      )
    ) {
      return;
    }
    const targetKey = modelKey(attempt.endpointId, attempt.modelId);
    if (
      scopes.some(
        (scope) =>
          scope.resource.kind === "model" &&
          scope.resource.id === targetKey &&
          this.ownsResource(auth.userId, scope.resource),
      )
    ) {
      return;
    }
    forbidden();
  }

  private activeScopes(
    auth: MobileAuthContext,
    capability: "models.read" | "models.chat",
    now: number,
  ): readonly MobileAuthGrantScope[] {
    if (!auth.grants.includes(capability)) return [];
    return (auth.grantScopes ?? []).filter(
      (scope) =>
        scope.capability === capability &&
        (scope.constraints.expiresAt === undefined ||
          scope.constraints.expiresAt > now),
    );
  }

  private hasGatewayScope(scopes: readonly MobileAuthGrantScope[]): boolean {
    return (
      this.gatewayId !== null &&
      scopes.some(
        (scope) =>
          scope.resource.kind === "gateway" &&
          scope.resource.id === this.gatewayId,
      )
    );
  }

  private ownsResource(
    userId: string,
    resource: { readonly kind: MobileAuthGrantScope["resource"]["kind"]; readonly id: string },
  ): boolean {
    if (resource.kind === "gateway") return resource.id === this.gatewayId;
    return this.resourceAuthorizer?.isOwnedByUser(userId, resource) ?? false;
  }
}

function modelKey(endpointId: string, modelId: string): string {
  return `${endpointId}::${modelId}`;
}

function forbidden(): never {
  throw new MobileProtocolError({
    code: "forbidden",
    safeToRetrySameOperation: true,
  });
}
