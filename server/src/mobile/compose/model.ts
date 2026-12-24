import type { MobileAuthContext, MobileOperationCallContext, MobileOperationHandlerResult } from "../protocol/types.js";
import { ComposeAuthorizer, type ComposeIdentityRepository } from "./authorization.js";
import {
  ComposeSessionCreateService,
  type ComposeSessionCreateDependencies,
} from "./sessionCreateService.js";
import {
  buildComposeTargets,
  type ComposeTargetsDependencies,
} from "./targetsModel.js";
import type {
  MobileComposeCreateInput,
  MobileComposeModel,
  MobileComposeTargetsResult,
} from "./types.js";

export interface GatewayMobileComposeModelOptions
  extends ComposeTargetsDependencies,
    ComposeSessionCreateDependencies {
  readonly identityRepository?: ComposeIdentityRepository;
}

export class GatewayMobileComposeModel implements MobileComposeModel {
  private readonly authorizer: ComposeAuthorizer;
  private readonly targetDeps: ComposeTargetsDependencies;
  private readonly creator: ComposeSessionCreateService;

  constructor(options: GatewayMobileComposeModelOptions = {}) {
    this.authorizer = new ComposeAuthorizer({
      identityRepository: options.identityRepository,
      now: options.now,
    });
    this.targetDeps = options;
    this.creator = new ComposeSessionCreateService(this.authorizer, options);
  }

  async listTargets(
    auth: MobileAuthContext,
    signal: AbortSignal,
    requestId?: string,
  ): Promise<MobileComposeTargetsResult> {
    return buildComposeTargets(auth, this.authorizer, this.targetDeps, signal, requestId);
  }

  async createSession(
    input: MobileComposeCreateInput,
    context: MobileOperationCallContext,
  ): Promise<MobileOperationHandlerResult> {
    return this.creator.create(input, context);
  }
}
