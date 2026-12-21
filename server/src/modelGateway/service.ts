import { randomUUID } from "node:crypto";
import { loadSecret } from "../env.js";
import {
  decryptModelCredential,
  encryptModelCredential,
  normalizeModelCredential,
  type ModelCredentialBinding,
} from "./credentialCrypto.js";
import { ModelGatewayError } from "./errors.js";
import {
  MODEL_ENDPOINT_PUBLIC_SCHEMA_VERSION,
  MODEL_ENDPOINT_SCHEMA_VERSION,
  type CreateModelEndpointInput,
  type DeleteModelEndpointInput,
  type ModelDescriptor,
  type ModelEndpointListOptions,
  type ModelEndpointOwnerView,
  type ModelEndpointPublicProjection,
  type ModelEndpointRecord,
  type ModelEndpointRepository,
  type ModelEndpointServiceOptions,
  type SetModelCredentialInput,
  type StoredModelCredential,
  type UpdateModelEndpointInput,
} from "./types.js";
import {
  assertProtocolAuthCompatibility,
  canonicalizeModelBaseUrl,
} from "./urlPolicy.js";
import {
  normalizeEndpointId,
  normalizeListOptions,
  normalizeModelDescriptors,
  normalizeTimeouts,
  normalizeUserId,
  validateClearCredentialInput,
  validateCreateEndpointInput,
  validateDeleteEndpointInput,
  validateSetCredentialInput,
  validateUpdateEndpointInput,
} from "./validation.js";

const ENDPOINT_ID_RE =
  /^me:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function unavailable(message = "Model credential is unavailable"): never {
  throw new ModelGatewayError(409, "credential_unavailable", message);
}

function endpointNotFound(): never {
  throw new ModelGatewayError(404, "model_endpoint_not_found", "Model endpoint was not found");
}

function endpointConflict(): never {
  throw new ModelGatewayError(
    409,
    "model_endpoint_revision_conflict",
    "Model endpoint was changed by another operation",
  );
}

function credentialConflict(): never {
  throw new ModelGatewayError(
    409,
    "credential_revision_conflict",
    "Model credential was changed by another operation",
  );
}

function cloneModels(models: readonly ModelDescriptor[]): ModelDescriptor[] {
  return models.map((model) => ({
    ...model,
    capabilities: { ...model.capabilities },
  }));
}

function ownerView(endpoint: ModelEndpointRecord): ModelEndpointOwnerView {
  return {
    id: endpoint.id,
    schemaVersion: MODEL_ENDPOINT_SCHEMA_VERSION,
    displayName: endpoint.displayName,
    protocol: endpoint.protocol,
    baseUrl: endpoint.baseUrl,
    networkClass: endpoint.networkClass,
    authMode: endpoint.authMode,
    credentialConfigured: endpoint.credentialRevision !== null,
    credentialHint: endpoint.credentialHint,
    credentialRevision: endpoint.credentialRevision,
    revision: endpoint.revision,
    enabled: endpoint.enabled,
    models: cloneModels(endpoint.models),
    timeouts: { ...endpoint.timeouts },
    createdAt: endpoint.createdAt,
    updatedAt: endpoint.updatedAt,
  };
}

function publicProjection(endpoint: ModelEndpointRecord): ModelEndpointPublicProjection {
  return {
    id: endpoint.id,
    schemaVersion: MODEL_ENDPOINT_PUBLIC_SCHEMA_VERSION,
    displayName: endpoint.displayName,
    protocol: endpoint.protocol,
    available:
      endpoint.enabled &&
      (endpoint.authMode === "none" || endpoint.credentialRevision !== null),
    models: cloneModels(endpoint.models),
  };
}

function defaultEndpointId(): string {
  return `me:v1:${randomUUID()}`;
}

export class ModelEndpointService {
  private readonly repository: ModelEndpointRepository;
  private readonly getMasterSecret: () => Buffer;
  private readonly now: () => number;
  private readonly newEndpointId: () => string;

  constructor(options: ModelEndpointServiceOptions) {
    if (!options?.repository) {
      throw new ModelGatewayError(500, "internal_error", "Endpoint repository is required");
    }
    this.repository = options.repository;
    this.getMasterSecret = options.getMasterSecret ?? (() => loadSecret());
    this.now = options.now ?? (() => Date.now());
    this.newEndpointId = options.newEndpointId ?? defaultEndpointId;
  }

  listEndpoints(userId: string, options?: ModelEndpointListOptions): ModelEndpointOwnerView[] {
    const normalizedUser = normalizeUserId(userId);
    const normalizedOptions = normalizeListOptions(options);
    return this.repository
      .listEndpoints(normalizedUser, normalizedOptions)
      .map(ownerView);
  }

  getEndpoint(userId: string, endpointId: string): ModelEndpointOwnerView {
    const normalizedUser = normalizeUserId(userId);
    const normalizedEndpoint = normalizeEndpointId(endpointId);
    const endpoint = this.repository.getEndpoint(normalizedUser, normalizedEndpoint);
    if (!endpoint) endpointNotFound();
    return ownerView(endpoint);
  }

  listPublicProjection(userId: string): ModelEndpointPublicProjection[] {
    const normalizedUser = normalizeUserId(userId);
    return this.repository.listEndpoints(normalizedUser).map(publicProjection);
  }

  getPublicProjection(userId: string, endpointId: string): ModelEndpointPublicProjection {
    const normalizedUser = normalizeUserId(userId);
    const normalizedEndpoint = normalizeEndpointId(endpointId);
    const endpoint = this.repository.getEndpoint(normalizedUser, normalizedEndpoint);
    if (!endpoint) endpointNotFound();
    return publicProjection(endpoint);
  }

  createEndpoint(userId: string, input: CreateModelEndpointInput): ModelEndpointOwnerView {
    const normalizedUser = normalizeUserId(userId);
    const normalized = validateCreateEndpointInput(input);
    const canonical = canonicalizeModelBaseUrl(normalized.baseUrl, normalized.networkClass);
    assertProtocolAuthCompatibility(
      normalized.protocol,
      normalized.authMode,
      normalized.networkClass,
    );

    const id = this.newEndpointId();
    if (typeof id !== "string" || !ENDPOINT_ID_RE.test(id)) {
      throw new ModelGatewayError(500, "internal_error", "Endpoint ID generator is invalid");
    }
    const createdAt = this.timestamp();
    const hasCredential = normalized.credential !== undefined;
    if (normalized.authMode === "none" && hasCredential) {
      throw new ModelGatewayError(
        400,
        "credential_present",
        "An unauthenticated endpoint cannot store a credential",
      );
    }
    const enabled = normalized.enabled ?? (normalized.authMode === "none" || hasCredential);
    if (enabled && normalized.authMode !== "none" && !hasCredential) {
      throw new ModelGatewayError(
        409,
        "credential_required",
        "Enable the endpoint only after configuring its credential",
      );
    }

    let credential: StoredModelCredential | null = null;
    if (hasCredential) {
      const encrypted = this.encryptCredential(
        normalized.credential!,
        {
          userId: normalizedUser,
          endpointId: id,
          credentialRevision: 1,
        },
        createdAt,
      );
      credential = {
        userId: normalizedUser,
        endpointId: id,
        revision: 1,
        envelope: encrypted.envelope,
        hint: encrypted.hint,
        updatedAt: createdAt,
      };
    }

    const endpoint: ModelEndpointRecord = {
      userId: normalizedUser,
      id,
      schemaVersion: MODEL_ENDPOINT_SCHEMA_VERSION,
      displayName: normalized.displayName,
      protocol: normalized.protocol,
      baseUrl: canonical.baseUrl,
      networkClass: canonical.networkClass,
      authMode: normalized.authMode,
      enabled,
      revision: 1,
      credentialRevision: credential?.revision ?? null,
      credentialHint: credential?.hint ?? null,
      models: normalizeModelDescriptors(normalized.models),
      timeouts: normalizeTimeouts(normalized.timeouts),
      createdAt,
      updatedAt: createdAt,
    };
    this.repository.transaction(() => {
      this.repository.insertEndpoint(endpoint, credential);
    });
    return ownerView(endpoint);
  }

  updateEndpoint(
    userId: string,
    endpointId: string,
    input: UpdateModelEndpointInput,
  ): ModelEndpointOwnerView {
    const normalizedUser = normalizeUserId(userId);
    const normalizedEndpoint = normalizeEndpointId(endpointId);
    const patch = validateUpdateEndpointInput(input);
    return this.repository.transaction(() => {
      const current = this.repository.getEndpoint(normalizedUser, normalizedEndpoint);
      if (!current) endpointNotFound();
      if (current.revision !== patch.expectedRevision) endpointConflict();

      const nextProtocol = patch.protocol ?? current.protocol;
      const nextAuthMode = patch.authMode ?? current.authMode;
      const nextNetworkClass = patch.networkClass ?? current.networkClass;
      const nextBaseUrl = patch.baseUrl ?? current.baseUrl;
      const canonical = canonicalizeModelBaseUrl(nextBaseUrl, nextNetworkClass);
      assertProtocolAuthCompatibility(nextProtocol, nextAuthMode, nextNetworkClass);
      const hasCredential = current.credentialRevision !== null;
      if (hasCredential && nextAuthMode === "none") {
        throw new ModelGatewayError(
          409,
          "credential_present",
          "Clear the stored credential before selecting unauthenticated mode",
        );
      }
      if (
        hasCredential &&
        (nextProtocol !== current.protocol || nextAuthMode !== current.authMode)
      ) {
        throw new ModelGatewayError(
          409,
          "credential_rotation_required",
          "Clear and replace the credential before changing protocol or authentication",
        );
      }
      const nextEnabled = patch.enabled ?? current.enabled;
      if (nextEnabled && nextAuthMode !== "none" && !hasCredential) {
        throw new ModelGatewayError(
          409,
          "credential_required",
          "Configure a credential before enabling this endpoint",
        );
      }
      const next: ModelEndpointRecord = {
        ...current,
        displayName: patch.displayName ?? current.displayName,
        protocol: nextProtocol,
        baseUrl: canonical.baseUrl,
        networkClass: canonical.networkClass,
        authMode: nextAuthMode,
        enabled: nextEnabled,
        revision: current.revision + 1,
        models:
          patch.models !== undefined ? normalizeModelDescriptors(patch.models) : cloneModels(current.models),
        timeouts: patch.timeouts
          ? { ...current.timeouts, ...patch.timeouts }
          : { ...current.timeouts },
        updatedAt: this.timestamp(),
      };
      if (!this.repository.replaceEndpoint(next, patch.expectedRevision)) endpointConflict();
      return ownerView(next);
    });
  }

  setCredential(
    userId: string,
    endpointId: string,
    input: SetModelCredentialInput,
  ): ModelEndpointOwnerView {
    const normalizedUser = normalizeUserId(userId);
    const normalizedEndpoint = normalizeEndpointId(endpointId);
    const normalized = validateSetCredentialInput(input);
    return this.repository.transaction(() => {
      const current = this.repository.getEndpoint(normalizedUser, normalizedEndpoint);
      if (!current) endpointNotFound();
      if (current.authMode === "none") {
        throw new ModelGatewayError(
          400,
          "invalid_credential",
          "An unauthenticated endpoint does not accept credentials",
        );
      }
      if (current.credentialRevision !== normalized.expectedCredentialRevision) {
        credentialConflict();
      }
      const nextCredentialRevision = (current.credentialRevision ?? 0) + 1;
      const updatedAt = this.timestamp();
      const encrypted = this.encryptCredential(
        normalized.credential,
        {
          userId: normalizedUser,
          endpointId: normalizedEndpoint,
          credentialRevision: nextCredentialRevision,
        },
        updatedAt,
      );
      const credential: StoredModelCredential = {
        userId: normalizedUser,
        endpointId: normalizedEndpoint,
        revision: nextCredentialRevision,
        envelope: encrypted.envelope,
        hint: encrypted.hint,
        updatedAt,
      };
      const next: ModelEndpointRecord = {
        ...current,
        revision: current.revision + 1,
        credentialRevision: nextCredentialRevision,
        credentialHint: credential.hint,
        updatedAt,
      };
      if (
        !this.repository.setCredential(
          next,
          credential,
          current.revision,
          normalized.expectedCredentialRevision,
        )
      ) {
        credentialConflict();
      }
      return ownerView(next);
    });
  }

  clearCredential(
    userId: string,
    endpointId: string,
    input: { expectedCredentialRevision: number; confirm: true },
  ): ModelEndpointOwnerView {
    const normalizedUser = normalizeUserId(userId);
    const normalizedEndpoint = normalizeEndpointId(endpointId);
    const normalized = validateClearCredentialInput(input);
    return this.repository.transaction(() => {
      const current = this.repository.getEndpoint(normalizedUser, normalizedEndpoint);
      if (!current) endpointNotFound();
      if (current.credentialRevision === null) {
        throw new ModelGatewayError(404, "credential_not_found", "Model credential is not configured");
      }
      if (current.credentialRevision !== normalized.expectedCredentialRevision) {
        credentialConflict();
      }
      const updatedAt = this.timestamp();
      const nextRevision = current.revision + 1;
      if (
        !this.repository.clearCredential(
          normalizedUser,
          normalizedEndpoint,
          nextRevision,
          updatedAt,
          current.revision,
          normalized.expectedCredentialRevision,
        )
      ) {
        credentialConflict();
      }
      return ownerView({
        ...current,
        enabled: false,
        revision: nextRevision,
        credentialRevision: null,
        credentialHint: null,
        updatedAt,
      });
    });
  }

  deleteEndpoint(
    userId: string,
    endpointId: string,
    input: DeleteModelEndpointInput,
  ): void {
    const normalizedUser = normalizeUserId(userId);
    const normalizedEndpoint = normalizeEndpointId(endpointId);
    const normalized = validateDeleteEndpointInput(input);
    this.repository.transaction(() => {
      const current = this.repository.getEndpoint(normalizedUser, normalizedEndpoint);
      if (!current) endpointNotFound();
      if (current.revision !== normalized.expectedRevision) endpointConflict();
      if (
        !this.repository.deleteEndpoint(
          normalizedUser,
          normalizedEndpoint,
          normalized.expectedRevision,
        )
      ) {
        endpointConflict();
      }
    });
  }

  /**
   * Opens a credential only for the duration of an outbound adapter operation.
   * The endpoint snapshot and decrypted buffer are zeroed before this returns.
   */
  async withCredential<T>(
    userId: string,
    endpointId: string,
    operation: (credential: Buffer, endpoint: ModelEndpointOwnerView) => T | Promise<T>,
  ): Promise<T> {
    const normalizedUser = normalizeUserId(userId);
    const normalizedEndpoint = normalizeEndpointId(endpointId);
    const endpoint = this.repository.getEndpoint(normalizedUser, normalizedEndpoint);
    if (!endpoint) endpointNotFound();
    if (!endpoint.enabled) unavailable("Model endpoint is disabled");
    if (endpoint.authMode === "none") unavailable("Model endpoint does not use a credential");
    const credential = this.repository.getCredential(normalizedUser, normalizedEndpoint);
    if (!credential || endpoint.credentialRevision === null) unavailable();
    if (credential.revision !== endpoint.credentialRevision) {
      throw new ModelGatewayError(500, "credential_corrupt", "Model credential revision is invalid");
    }
    const masterSecret = this.copyMasterSecret();
    let plaintext: Buffer | null = null;
    try {
      const binding: ModelCredentialBinding = {
        userId: normalizedUser,
        endpointId: normalizedEndpoint,
        credentialRevision: credential.revision,
      };
      plaintext = decryptModelCredential(credential.envelope, binding, masterSecret);
      return await operation(plaintext, ownerView(endpoint));
    } finally {
      plaintext?.fill(0);
      masterSecret.fill(0);
    }
  }

  private timestamp(): number {
    const value = this.now();
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new ModelGatewayError(500, "internal_error", "Clock provider is invalid");
    }
    return value;
  }

  private copyMasterSecret(): Buffer {
    let source: Buffer;
    try {
      source = this.getMasterSecret();
    } catch {
      throw new ModelGatewayError(
        503,
        "credential_unavailable",
        "Model credential storage is unavailable",
      );
    }
    if (!Buffer.isBuffer(source) || source.byteLength < 32) {
      throw new ModelGatewayError(
        503,
        "credential_unavailable",
        "Model credential storage is unavailable",
      );
    }
    return Buffer.from(source);
  }

  private encryptCredential(
    plaintext: string,
    binding: ModelCredentialBinding,
    updatedAt: number,
  ): { envelope: string; hint: string; updatedAt: number } {
    const normalized = normalizeModelCredential(plaintext);
    const masterSecret = this.copyMasterSecret();
    try {
      const envelope = encryptModelCredential(normalized.bytes, binding, masterSecret);
      return { envelope, hint: normalized.hint, updatedAt };
    } finally {
      normalized.bytes.fill(0);
      masterSecret.fill(0);
    }
  }
}

export function createModelEndpointService(
  options: ModelEndpointServiceOptions,
): ModelEndpointService {
  return new ModelEndpointService(options);
}
