import { createHash } from "node:crypto";
import {
  NAMESPACED_NAME_PATTERN,
  type CapabilityDescriptor,
  type CapabilityMethodDescriptor,
} from "@sovrel/mobile-contracts";
import { MobileProtocolError } from "./errors.js";
import { canonicalJson } from "./fingerprint.js";
import type {
  MobileBinaryTransferHandler,
  MobileAuthContext,
  MobileCapabilityDeclaration,
  MobileMethodRegistration,
  ResolvedCapabilitySet,
  ResolvedMobileMethod,
} from "./types.js";

const BUILT_IN_CAPABILITIES: readonly CapabilityDescriptor[] = Object.freeze([
  {
    id: "core.protocol",
    revision: 1,
    support: "supported",
    methods: [
      { name: "capability.list", revision: 1, safety: "read" },
      { name: "protocol.cancel", revision: 1, safety: "read" },
    ],
  },
  {
    id: "core.operations",
    revision: 1,
    support: "supported",
    methods: [{ name: "operations.status", revision: 1, safety: "read" }],
  },
]);

const BUILT_IN_METHOD_NAMES = new Set(
  BUILT_IN_CAPABILITIES.flatMap((capability) => capability.methods.map((method) => method.name)),
);

export class MobileProtocolRegistry {
  private readonly declarations = new Map<string, MobileCapabilityDeclaration>();
  private readonly registrations = new Map<string, MobileMethodRegistration>();
  private binaryTransferHandler: MobileBinaryTransferHandler | undefined;

  declareCapability(declaration: MobileCapabilityDeclaration): this {
    validateCapabilityDeclaration(declaration);
    if (BUILT_IN_CAPABILITIES.some((capability) => capability.id === declaration.id)) {
      throw new Error(`Capability '${declaration.id}' is reserved`);
    }
    const existing = this.declarations.get(declaration.id);
    if (existing) {
      if (existing.revision !== declaration.revision || existing.support !== declaration.support) {
        throw new Error(`Capability '${declaration.id}' was declared with a conflicting definition`);
      }
      return this;
    }
    this.declarations.set(declaration.id, Object.freeze({ ...declaration }));
    return this;
  }

  registerMethod(registration: MobileMethodRegistration): this {
    validateRegistration(registration);
    if (!this.declarations.has(registration.capabilityId)) {
      throw new Error(
        `Capability '${registration.capabilityId}' must be declared before registering '${registration.name}'`,
      );
    }
    if (BUILT_IN_METHOD_NAMES.has(registration.name) || this.registrations.has(registration.name)) {
      throw new Error(`Method '${registration.name}' is already registered`);
    }
    this.registrations.set(registration.name, registration);
    return this;
  }

  registerBinaryTransferHandler(handler: MobileBinaryTransferHandler): this {
    if (typeof handler !== "function") {
      throw new Error("A mobile binary transfer handler is required");
    }
    if (this.binaryTransferHandler) {
      throw new Error("A mobile binary transfer handler is already registered");
    }
    this.binaryTransferHandler = handler;
    return this;
  }

  getBinaryTransferHandler(): MobileBinaryTransferHandler | undefined {
    return this.binaryTransferHandler;
  }

  resolve(auth: MobileAuthContext): ResolvedCapabilitySet {
    const grants = new Set(auth.grants);
    const methodMap = new Map<string, ResolvedMobileMethod>();
    const domainCapabilities: CapabilityDescriptor[] = [];

    for (const declaration of [...this.declarations.values()].sort((a, b) => a.id.localeCompare(b.id))) {
      const methods: CapabilityMethodDescriptor[] = [];
      for (const registration of this.registrations.values()) {
        if (registration.capabilityId !== declaration.id) continue;
        if (declaration.support !== "supported") continue;
        if (registration.requiredGrant && !grants.has(registration.requiredGrant)) continue;
        const descriptor: CapabilityMethodDescriptor = Object.freeze({
          name: registration.name,
          revision: registration.revision,
          safety: registration.safety,
        });
        methods.push(descriptor);
        methodMap.set(registration.name, {
          capability: { ...declaration, methods: [] },
          descriptor,
          registration,
        });
      }
      methods.sort((a, b) => a.name.localeCompare(b.name));
      const capability: CapabilityDescriptor = {
        id: declaration.id,
        revision: declaration.revision,
        support: declaration.support,
        methods,
      };
      domainCapabilities.push(capability);
      for (const method of capability.methods) {
        const existing = methodMap.get(method.name);
        if (existing) {
          methodMap.set(method.name, { ...existing, capability });
        }
      }
    }

    const capabilities = Object.freeze([
      ...BUILT_IN_CAPABILITIES.map((capability) => freezeCapability(capability)),
      ...domainCapabilities.map((capability) => freezeCapability(capability)),
    ]);
    const digestMaterial = capabilities.map((capability) => ({
      id: capability.id,
      revision: capability.revision,
      support: capability.support,
      methods: capability.methods.map((method) => ({
        name: method.name,
        revision: method.revision,
        safety: method.safety,
      })),
    }));
    const digest = createHash("sha256")
      .update(canonicalJson(JSON.parse(JSON.stringify(digestMaterial))), "utf8")
      .digest("hex");

    return { capabilities, digest, methods: methodMap };
  }
}

function freezeCapability(capability: CapabilityDescriptor): CapabilityDescriptor {
  return Object.freeze({
    ...capability,
    methods: Object.freeze(capability.methods.map((method) => Object.freeze({ ...method }))),
  });
}

function validateCapabilityDeclaration(declaration: MobileCapabilityDeclaration): void {
  if (!NAMESPACED_NAME_PATTERN.test(declaration.id)) {
    throw new Error(`Capability id '${declaration.id}' is not namespaced`);
  }
  if (!Number.isSafeInteger(declaration.revision) || declaration.revision <= 0) {
    throw new Error(`Capability '${declaration.id}' has an invalid revision`);
  }
  if (!["supported", "unsupported", "unknown"].includes(declaration.support)) {
    throw new Error(`Capability '${declaration.id}' has an invalid support value`);
  }
}

function validateRegistration(registration: MobileMethodRegistration): void {
  if (!NAMESPACED_NAME_PATTERN.test(registration.name)) {
    throw new Error(`Method '${registration.name}' must be namespaced as domain.action`);
  }
  if (!Number.isSafeInteger(registration.revision) || registration.revision <= 0) {
    throw new Error(`Method '${registration.name}' has an invalid revision`);
  }
  if (!["read", "stream", "operation"].includes(registration.safety)) {
    throw new Error(`Method '${registration.name}' has an invalid safety class`);
  }
  if (registration.requiredGrant !== undefined && !registration.requiredGrant.trim()) {
    throw new Error(`Method '${registration.name}' has an empty required grant`);
  }
  if (registration.safety === "read") {
    if (!Number.isFinite(registration.timeoutMs ?? 0)) {
      throw new Error(`Method '${registration.name}' has an invalid timeout`);
    }
    if (registration.timeoutMs !== undefined && registration.timeoutMs <= 0) {
      throw new Error(`Method '${registration.name}' has a non-positive timeout`);
    }
  }
  if (typeof registration.handler !== "function") {
    throw new Error(`Method '${registration.name}' requires a handler`);
  }
}

export function missingMethodError(methodName: string): MobileProtocolError {
  return new MobileProtocolError({
    code: "unsupported_capability",
    messageKey: "mobile.error.unsupported_capability",
    detail: `Method ${methodName} is not available to this device`,
    safeToRetrySameOperation: false,
  });
}
