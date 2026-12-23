import type { MobileIdentityService } from "../identity/service.js";
import type { MobileIdentityRepository } from "../identity/repository.js";
import type { MobileIdentityResult } from "../identity/types.js";
import { assertVerifiedSshDirectPolicy, sshRoutesAllowedByPolicy } from "./policy.js";
import type { SshDirectPolicy } from "./types.js";

export interface SshDirectRevocationIngress {
  revokeDevice(deviceId: string): Promise<void>;
  close(): Promise<void>;
}

export interface SshDirectRuntimeLike {
  readonly identityService: Pick<
    MobileIdentityService,
    "createPairingIntent" | "approvePairingRequest" | "revokeDevice"
  >;
  readonly identityRepository: Pick<
    MobileIdentityRepository,
    "findPairingRequestById" | "findIntentById"
  >;
  attachSshIngress?(ingress: SshDirectRevocationIngress): void;
}

const ATTACHED_POLICIES = new WeakMap<object, SshDirectPolicy>();
const ATTACHED_REPOSITORIES = new WeakMap<object, SshDirectRuntimeLike["identityRepository"]>();
const WRAPPED_SERVICES = new WeakSet<object>();
const ATTACHED_REVOCATION_INGRESSES = new WeakMap<object, Set<SshDirectRevocationIngress>>();
const WRAPPED_REVOCATION_SERVICES = new WeakSet<object>();

export function attachSshDirectRuntimePolicy(
  runtime: SshDirectRuntimeLike,
  policy: SshDirectPolicy,
  options: { readonly gatewayHttpPort: number; readonly mobileProtocolPort: number },
): void {
  assertVerifiedSshDirectPolicy(policy, options);
  const service = runtime.identityService;
  ATTACHED_POLICIES.set(service, policy);
  ATTACHED_REPOSITORIES.set(service, runtime.identityRepository);
  if (WRAPPED_SERVICES.has(service)) return;
  WRAPPED_SERVICES.add(service);

  const originalCreate = service.createPairingIntent.bind(service);
  service.createPairingIntent = ((input: Parameters<typeof originalCreate>[0]) => {
    const activePolicy = ATTACHED_POLICIES.get(service);
    if (
      activePolicy &&
      Array.isArray(input?.routes) &&
      !sshRoutesAllowedByPolicy(activePolicy, input.routes)
    ) {
      return policyFailure();
    }
    return originalCreate(input);
  }) as typeof service.createPairingIntent;

  const originalApprove = service.approvePairingRequest.bind(service);
  service.approvePairingRequest = ((input: Parameters<typeof originalApprove>[0]) => {
    const activePolicy = ATTACHED_POLICIES.get(service);
    const repository = ATTACHED_REPOSITORIES.get(service);
    if (activePolicy && repository) {
      const requestId =
        typeof input?.requestId === "string" ? input.requestId : null;
      const request = requestId
        ? repository.findPairingRequestById(requestId)
        : null;
      const intent = request ? repository.findIntentById(request.intentId) : null;
      if (intent && !sshRoutesAllowedByPolicy(activePolicy, intent.routes)) {
        return policyFailure();
      }
    }
    return originalApprove(input);
  }) as typeof service.approvePairingRequest;
}

export function attachSshDirectIngress(
  runtime: SshDirectRuntimeLike,
  ingress: SshDirectRevocationIngress,
): void {
  if (typeof runtime.attachSshIngress === "function") {
    runtime.attachSshIngress(ingress);
    return;
  }
  const service = runtime.identityService;
  let ingresses = ATTACHED_REVOCATION_INGRESSES.get(service);
  if (!ingresses) {
    ingresses = new Set();
    ATTACHED_REVOCATION_INGRESSES.set(service, ingresses);
  }
  ingresses.add(ingress);
  if (WRAPPED_REVOCATION_SERVICES.has(service)) return;
  WRAPPED_REVOCATION_SERVICES.add(service);
  const originalRevoke = service.revokeDevice.bind(service);
  service.revokeDevice = ((input: Parameters<typeof originalRevoke>[0]) => {
    const result = originalRevoke(input);
    if (result.ok) {
      for (const target of ATTACHED_REVOCATION_INGRESSES.get(service) ?? []) {
        void target.revokeDevice(input.deviceId).catch(() => {});
      }
    }
    return result;
  }) as typeof service.revokeDevice;
}

function policyFailure<T = never>(): MobileIdentityResult<T> {
  return Object.freeze({
    ok: false as const,
    error: Object.freeze({
      code: "ssh_direct_policy_required" as const,
      message: "SSH route is not authorized by verified Windows OpenSSH restriction evidence",
      httpStatus: 400,
      retryable: false,
    }),
  });
}
