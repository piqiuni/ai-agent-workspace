import type { RelayJoinAuthRequest } from "../authorizer.js";
import type { RelayPeerRole } from "../protocol.js";
import { cascadeAccountRevocation } from "./accountRevocation.js";
import { AccountService } from "./accountService.js";
import {
  countActiveRoutesForDevice,
  requireOwnedDevice,
  requireOwnedRoute,
} from "./controlSelectors.js";
import { createControlReferences, uniqueControlId } from "./controlReferences.js";
import { notifyConnectionRevoked } from "./connectionRevocation.js";
import { deviceView, routeView } from "./controlViews.js";
import {
  AccessMetadataTrail,
  AuditTrail,
  type AuditAppendInput,
} from "./audit.js";
import {
  buildControlMetrics,
  buildPublicRelaySnapshot,
  hydrateControlState,
} from "./controlState.js";
import { CredentialService } from "./credentialService.js";
import { PushCredentialStore } from "./pushStore.js";
import { TokenBucketRateLimiter } from "./rateLimiter.js";
import { applyRetentionPass } from "./retention.js";
import { SecretBox } from "./secretBox.js";
import { validatePublicRelayState } from "./snapshot.js";
import { authorizeControlPlaneP2PSignaling } from "../p2p/controlAuthorization.js";
import {
  type AuditEntry,
  type ControlPlaneMetricsSnapshot,
  type CreateAccountInput,
  type IssuedJoinCredential,
  type IssueCredentialOptions,
  type PublicAccountQuotas,
  type PublicAccountPage,
  type PublicAccountView,
  type PublicConnectionRevocation,
  type PublicDeviceView,
  type PublicJoinCredentialView,
  type PublicJoinDecision,
  type PublicP2PSignalingAuthorization,
  type PublicPolicyConfig,
  type PublicPushCredentialView,
  type PublicRelayControlPlaneOptions,
  type PublicRelayStateSnapshot,
  type PublicRetentionPolicy,
  type PublicRouteView,
  type RegisterDeviceInput,
  type RegisterPushCredentialInput,
  type RegisterRouteInput,
  type ResolvedPushCredential,
  type RetentionReport,
  type StoredAccount,
  type StoredDevice,
  type StoredJoinCredential,
  type StoredPushCredential,
  type StoredRoute,
} from "./types.js";
import {
  assertExactKeys,
  deriveKey,
  deviceIdMatchesKind,
  generateDeviceId,
  generateRouteId,
  isRecord,
  isValidAccountId,
  isValidCredentialId,
  isValidPushCredentialId,
  resolvePublicPolicy,
  resolveRetentionPolicy,
  requireBoundedString,
  requireSafeInteger,
  validateDeviceId,
  validateDeviceKind,
  validateDisplayName,
  validateKeyEpoch,
  validateRouteId,
  validateRouteLabel,
  validatedRootKey,
  PublicRelayError,
} from "./validation.js";

export class PublicRelayControlPlane {
  readonly #now: () => number;
  readonly #policy: PublicPolicyConfig;
  readonly #retention: PublicRetentionPolicy;
  readonly #metadataKey: Buffer;
  readonly #references: ReturnType<typeof createControlReferences>;
  readonly #secretBox: SecretBox | null;
  readonly #accountService: AccountService;
  readonly #pushStore: PushCredentialStore;
  readonly #credentialService: CredentialService;
  readonly #onPersist: ((snapshot: PublicRelayStateSnapshot) => void) | undefined;
  readonly #onConnectionRevoked: ((event: PublicConnectionRevocation) => void) | undefined;
  readonly #ipJoinLimiter: TokenBucketRateLimiter;
  readonly #accountJoinLimiters = new Map<string, TokenBucketRateLimiter>();
  readonly #credentialIssueLimiters = new Map<string, TokenBucketRateLimiter>();

  #accounts = new Map<string, StoredAccount>();
  #devices = new Map<string, StoredDevice>();
  #routes = new Map<string, StoredRoute>();
  #credentials = new Map<string, StoredJoinCredential>();
  #pushCredentials = new Map<string, StoredPushCredential>();
  #credentialsByRoute = new Map<string, string[]>();
  #deviceIdsByAccount = new Map<string, Set<string>>();
  #routeIdsByAccount = new Map<string, Set<string>>();
  #routeIdsByDevice = new Map<string, Set<string>>();
  #audit: AuditTrail;
  #access: AccessMetadataTrail;
  #retentionRuns = 0;
  #prunedAudit = 0;
  #prunedAccessMetadata = 0;
  #prunedCredentials = 0;
  #prunedPushCredentials = 0;
  #prunedRoutes = 0;
  #prunedDevices = 0;
  #persistenceFailures = 0;

  constructor(options: PublicRelayControlPlaneOptions) {
    this.#now = options.now ?? Date.now;
    this.#policy = resolvePublicPolicy(options.policy);
    this.#retention = resolveRetentionPolicy(options.retention);
    this.#metadataKey = deriveKey(
      validatedRootKey(options.metadataHmacKey),
      "sovrel-relay-public-metadata-v1",
    );
    this.#references = createControlReferences(this.#metadataKey);
    this.#secretBox =
      options.pushEncryptionKey === undefined
        ? null
        : new SecretBox(options.pushEncryptionKey);
    this.#audit = new AuditTrail(
      this.#retention.auditRetentionMs,
      this.#retention.maxAuditEntries,
    );
    this.#access = new AccessMetadataTrail(this.#retention.maxAccessMetadataEntries);
    this.#pushStore = new PushCredentialStore({
      now: this.#now,
      accounts: () => this.#accounts,
      devices: () => this.#devices,
      routes: () => this.#routes,
      pushCredentials: () => this.#pushCredentials,
      secretBox: this.#secretBox,
      appendAudit: (input) => this.#appendAudit(input),
      reference: (domain, value) => this.#references.ref(domain, value),
      transaction: (operation) => this.#transaction(operation),
    });
    this.#onPersist = options.onPersist;
    this.#onConnectionRevoked = options.onConnectionRevoked;
    this.#ipJoinLimiter = new TokenBucketRateLimiter(
      this.#policy.joinAttemptsPerIp,
      this.#policy.rateWindowMs,
      this.#policy.maxRateLimiterKeys,
    );
    this.#credentialService = new CredentialService({
      now: this.#now,
      policy: this.#policy,
      retention: this.#retention,
      accounts: () => this.#accounts,
      devices: () => this.#devices,
      routes: () => this.#routes,
      credentials: () => this.#credentials,
      credentialsByRoute: () => this.#credentialsByRoute,
      access: () => this.#access,
      ipJoinLimiter: this.#ipJoinLimiter,
      accountJoinLimiters: this.#accountJoinLimiters,
      credentialIssueLimiters: this.#credentialIssueLimiters,
      transaction: (operation) => this.#transaction(operation),
      appendAudit: (input) => this.#appendAudit(input),
      reference: (domain, value) => this.#references.ref(domain, value),
      clientRef: (remoteAddress) => this.#references.ip(remoteAddress),
    });
    this.#accountService = new AccountService({
      now: this.#now,
      maxAccounts: this.#policy.maxAccounts,
      accounts: () => this.#accounts,
      deviceIdsByAccount: () => this.#deviceIdsByAccount,
      routeIdsByAccount: () => this.#routeIdsByAccount,
      transaction: (operation) => this.#transaction(operation),
      appendAudit: (input) => this.#appendAudit(input),
      reference: (domain, value) => this.#references.ref(domain, value),
      onRevoke: (accountId, now) =>
        cascadeAccountRevocation(
          {
            devices: this.#devices,
            routes: this.#routes,
            deviceIdsByAccount: this.#deviceIdsByAccount,
            routeIdsByAccount: this.#routeIdsByAccount,
            credentialService: this.#credentialService,
            pushStore: this.#pushStore,
            appendAudit: (input) => this.#appendAudit(input),
            reference: (domain, value) => this.#references.ref(domain, value),
          },
          accountId,
          now,
        ),
      onSuspend: (accountId) =>
        notifyConnectionRevoked(
          this.#onConnectionRevoked,
          this.#routeIdsByAccount.get(accountId) ?? [],
          "account_suspended",
        ),
    });

    if (options.state !== undefined) {
      let validated: PublicRelayStateSnapshot;
      try {
        validated = validatePublicRelayState(options.state);
      } catch (error) {
        throw new PublicRelayError(
          "state_invalid",
          error instanceof Error ? error.message.slice(0, 200) : "state snapshot is invalid",
        );
      }
      this.#hydrateDomain(validated);
      this.#pushStore.verifyKeyMaterial();
    }
  }

  static fromSnapshot(
    snapshot: PublicRelayStateSnapshot,
    options: Omit<PublicRelayControlPlaneOptions, "state">,
  ): PublicRelayControlPlane {
    return new PublicRelayControlPlane({ ...options, state: snapshot });
  }

  get policy(): PublicPolicyConfig {
    return this.#policy;
  }

  get retention(): PublicRetentionPolicy {
    return this.#retention;
  }

  authenticateAccountToken(token: string): PublicAccountView | null {
    return this.#accountService.authenticateToken(token);
  }

  getAccount(accountId: string): PublicAccountView {
    return this.#accountService.get(accountId);
  }

  createAccount(input: CreateAccountInput): {
    readonly account: PublicAccountView;
    readonly adminToken: string;
  } {
    return this.#accountService.create(input);
  }

  rotateAccountAdminToken(accountId: string): {
    readonly account: PublicAccountView;
    readonly adminToken: string;
  } {
    return this.#accountService.rotateToken(accountId);
  }

  suspendAccount(accountId: string): PublicAccountView {
    return this.#accountService.suspend(accountId);
  }

  resumeAccount(accountId: string): PublicAccountView {
    return this.#accountService.resume(accountId);
  }

  revokeAccount(accountId: string): PublicAccountView {
    const revoked = this.#accountService.revoke(accountId);
    notifyConnectionRevoked(this.#onConnectionRevoked, this.#routeIdsByAccount.get(accountId) ?? [], "account_revoked");
    return revoked;
  }

  listAccounts(limit = 200, cursor?: string): PublicAccountPage {
    const bounded = requireSafeInteger(limit, "limit", 1, 200);
    if (cursor !== undefined && !isValidAccountId(cursor)) {
      throw new PublicRelayError("invalid_request", "cursor is invalid");
    }
    const ids = [...this.#accounts.keys()]
      .sort()
      .filter((id) => cursor === undefined || id > cursor);
    const page = ids.slice(0, bounded);
    const nextCursor = ids.length > bounded ? page[page.length - 1]! : null;
    return Object.freeze({
      accounts: Object.freeze(page.map((id) => this.#accountService.get(id))),
      nextCursor,
    });
  }

  registerDevice(accountId: string, input: RegisterDeviceInput): PublicDeviceView {
    const account = this.#requireActiveAccount(accountId);
    if (!isRecord(input)) throw new PublicRelayError("invalid_request", "device input is required");
    assertExactKeys(input, ["kind", "displayName"], ["deviceId", "keyEpoch"], "device");
    const kind = validateDeviceKind(input.kind);
    const displayName = validateDisplayName(input.displayName);
    const deviceId =
      input.deviceId === undefined
        ? uniqueControlId(() => generateDeviceId(kind), (value) => this.#devices.has(value))
        : validateDeviceId(input.deviceId, kind);
    if (this.#devices.has(deviceId)) {
      throw new PublicRelayError("device_id_unavailable", "deviceId is unavailable");
    }
    const keyEpoch = input.keyEpoch === undefined ? 1 : validateKeyEpoch(input.keyEpoch);
    const deviceCount = this.#deviceIdsByAccount.get(accountId)?.size ?? 0;
    if (deviceCount >= account.quotas.maxDevices) {
      throw new PublicRelayError("quota_exceeded", "device quota has been reached");
    }
    const now = this.#now();
    const stored: StoredDevice = Object.freeze({
      deviceId,
      accountId,
      kind,
      displayName,
      keyEpoch,
      status: "active",
      createdAt: now,
      updatedAt: now,
      revokedAt: null,
    });
    return this.#transaction(() => {
      this.#devices.set(deviceId, stored);
      this.#deviceIdsByAccount.get(accountId)?.add(deviceId);
      this.#routeIdsByDevice.set(deviceId, new Set());
      this.#appendAudit({
        timestamp: now,
        accountId,
        actor: "account",
        action: "device_registered",
        result: "success",
        resourceType: "device",
        resourceRef: this.#references.ref("device", deviceId),
      });
      return deviceView(stored);
    });
  }

  listDevices(accountId: string): readonly PublicDeviceView[] {
    this.#requireAccount(accountId);
    const ids = [...(this.#deviceIdsByAccount.get(accountId) ?? [])].sort();
    return Object.freeze(
      ids.flatMap((id) => {
        const device = this.#devices.get(id);
        return device ? [deviceView(device)] : [];
      }),
    );
  }

  revokeDevice(accountId: string, deviceId: string): PublicDeviceView {
    const device = requireOwnedDevice(this.#devices, accountId, deviceId);
    if (device.status === "revoked") {
      notifyConnectionRevoked(this.#onConnectionRevoked, this.#routeIdsByDevice.get(deviceId) ?? [], "device_revoked");
      return deviceView(device);
    }
    const now = this.#now();
    const revoked = this.#transaction(() => {
      const updated: StoredDevice = Object.freeze({
        ...device,
        status: "revoked",
        revokedAt: now,
        updatedAt: now,
      });
      this.#devices.set(deviceId, updated);
      this.#appendAudit({
        timestamp: now,
        accountId,
        actor: "account",
        action: "device_revoked",
        result: "success",
        resourceType: "device",
        resourceRef: this.#references.ref("device", deviceId),
      });
      this.#pushStore.invalidateActiveForDevice(accountId, deviceId, "device_revoked", now);
      for (const routeId of [...(this.#routeIdsByDevice.get(deviceId) ?? [])]) {
        const route = this.#routes.get(routeId);
        if (route && route.accountId === accountId && route.status === "active") {
          this.#revokeRouteInternal(route, "device_revoked", now);
        }
      }
      return deviceView(updated);
    });
    notifyConnectionRevoked(this.#onConnectionRevoked, this.#routeIdsByDevice.get(deviceId) ?? [], "device_revoked");
    return revoked;
  }

  rotateDeviceKeyEpoch(
    accountId: string,
    deviceId: string,
    keyEpochInput: number,
  ): PublicDeviceView {
    const device = requireOwnedDevice(this.#devices, accountId, deviceId);
    if (device.status !== "active") {
      throw new PublicRelayError("device_inactive", "device is revoked");
    }
    const keyEpoch = validateKeyEpoch(keyEpochInput);
    if (keyEpoch <= device.keyEpoch) {
      throw new PublicRelayError("invalid_request", "keyEpoch must advance");
    }
    const now = this.#now();
    const rotated = this.#transaction(() => {
      const updated: StoredDevice = Object.freeze({
        ...device,
        keyEpoch,
        updatedAt: now,
      });
      this.#devices.set(deviceId, updated);
      this.#appendAudit({
        timestamp: now,
        accountId,
        actor: "account",
        action: "device_key_epoch_rotated",
        result: "success",
        resourceType: "device",
        resourceRef: this.#references.ref("device", deviceId),
      });
      this.#credentialService.revokeActiveForDevice(deviceId, "key_rotated", now);
      this.#pushStore.invalidateActiveForDevice(accountId, deviceId, "key_rotated", now);
      return deviceView(updated);
    });
    notifyConnectionRevoked(this.#onConnectionRevoked, this.#routeIdsByDevice.get(deviceId) ?? [], "device_key_rotated");
    return rotated;
  }

  registerRoute(accountId: string, input: RegisterRouteInput): PublicRouteView {
    const account = this.#requireActiveAccount(accountId);
    if (!isRecord(input)) throw new PublicRelayError("invalid_request", "route input is required");
    assertExactKeys(
      input,
      ["gatewayDeviceId", "mobileDeviceId"],
      ["routeId", "label", "expiresAt"],
      "route",
    );
    const gatewayDeviceId = validateDeviceId(input.gatewayDeviceId, "gateway");
    const mobileDeviceId = validateDeviceId(input.mobileDeviceId, "mobile");
    const gateway = requireOwnedDevice(this.#devices, accountId, gatewayDeviceId);
    const mobile = requireOwnedDevice(this.#devices, accountId, mobileDeviceId);
    if (gateway.status !== "active" || mobile.status !== "active") {
      throw new PublicRelayError("device_inactive", "route devices must be active");
    }
    if (gateway.kind !== "gateway" || mobile.kind !== "mobile") {
      throw new PublicRelayError("invalid_request", "route device kinds do not match");
    }
    const routeId =
      input.routeId === undefined
        ? uniqueControlId(generateRouteId, (value) => this.#routes.has(value))
        : validateRouteId(input.routeId);
    if (this.#routes.has(routeId)) {
      throw new PublicRelayError("route_id_unavailable", "routeId is unavailable");
    }
    const label = validateRouteLabel(input.label);
    const now = this.#now();
    let expiresAt: number | null = null;
    if (input.expiresAt !== undefined && input.expiresAt !== null) {
      expiresAt = requireSafeInteger(input.expiresAt, "expiresAt", now + 1);
    }
    const accountRouteCount = this.#routeIdsByAccount.get(accountId)?.size ?? 0;
    if (accountRouteCount >= account.quotas.maxRoutes) {
      throw new PublicRelayError("quota_exceeded", "route quota has been reached");
    }
    if (
      countActiveRoutesForDevice(
        this.#routes,
        this.#routeIdsByDevice,
        gatewayDeviceId,
        now,
      ) >= account.quotas.maxRoutesPerDevice ||
      countActiveRoutesForDevice(
        this.#routes,
        this.#routeIdsByDevice,
        mobileDeviceId,
        now,
      ) >= account.quotas.maxRoutesPerDevice
    ) {
      throw new PublicRelayError("quota_exceeded", "per-device route quota has been reached");
    }
    const stored: StoredRoute = Object.freeze({
      routeId,
      accountId,
      gatewayDeviceId,
      mobileDeviceId,
      label,
      status: "active",
      createdAt: now,
      updatedAt: now,
      expiresAt,
      revokedAt: null,
    });
    return this.#transaction(() => {
      this.#routes.set(routeId, stored);
      this.#routeIdsByAccount.get(accountId)?.add(routeId);
      this.#routeIdsByDevice.get(gatewayDeviceId)?.add(routeId);
      this.#routeIdsByDevice.get(mobileDeviceId)?.add(routeId);
      this.#credentialsByRoute.set(routeId, []);
      this.#appendAudit({
        timestamp: now,
        accountId,
        actor: "account",
        action: "route_registered",
        result: "success",
        resourceType: "route",
        resourceRef: this.#references.ref("route", routeId),
      });
      return routeView(stored);
    });
  }

  listRoutes(accountId: string): readonly PublicRouteView[] {
    this.#requireAccount(accountId);
    const ids = [...(this.#routeIdsByAccount.get(accountId) ?? [])].sort();
    return Object.freeze(
      ids.flatMap((id) => {
        const route = this.#routes.get(id);
        return route ? [routeView(route)] : [];
      }),
    );
  }

  getRouteView(accountId: string, routeId: string): PublicRouteView {
    return routeView(requireOwnedRoute(this.#routes, accountId, routeId));
  }

  revokeRoute(accountId: string, routeId: string): PublicRouteView {
    const route = requireOwnedRoute(this.#routes, accountId, routeId);
    if (route.status === "revoked") {
      notifyConnectionRevoked(this.#onConnectionRevoked, [routeId], "route_revoked");
      return routeView(route);
    }
    const now = this.#now();
    const revoked = this.#transaction(() => {
      this.#revokeRouteInternal(route, "account_action", now);
      return routeView(this.#routes.get(routeId) ?? route);
    });
    notifyConnectionRevoked(this.#onConnectionRevoked, [routeId], "route_revoked");
    return revoked;
  }

  issueJoinCredential(
    accountId: string,
    routeId: string,
    roleInput: RelayPeerRole,
    options?: IssueCredentialOptions,
  ): IssuedJoinCredential {
    return this.#credentialService.issue(accountId, routeId, roleInput, options);
  }

  rotateJoinCredential(
    accountId: string,
    routeId: string,
    roleInput: RelayPeerRole,
    options?: IssueCredentialOptions,
  ): IssuedJoinCredential {
    return this.#credentialService.rotate(accountId, routeId, roleInput, options);
  }

  revokeCredential(accountId: string, credentialId: string): PublicJoinCredentialView {
    return this.#credentialService.revoke(accountId, credentialId);
  }

  listJoinCredentials(
    accountId: string,
    routeId?: string,
  ): readonly PublicJoinCredentialView[] {
    return this.#credentialService.list(accountId, routeId);
  }

  registerPushCredential(
    accountId: string,
    input: RegisterPushCredentialInput,
  ): PublicPushCredentialView {
    this.#requireAccount(accountId);
    return this.#pushStore.register(accountId, input);
  }

  listPushCredentials(accountId: string): readonly PublicPushCredentialView[] {
    this.#requireAccount(accountId);
    return this.#pushStore.list(accountId);
  }

  revokePushCredential(
    accountId: string,
    deviceId: string,
    platformInput: string,
  ): PublicPushCredentialView {
    this.#requireAccount(accountId);
    return this.#pushStore.revoke(accountId, deviceId, platformInput);
  }

  resolvePushCredential(
    accountId: string,
    deviceId: string,
    platformInput: string,
  ): ResolvedPushCredential | null {
    return this.#pushStore.resolve(accountId, deviceId, platformInput);
  }

  controlClientRef(remoteAddress: string | null): string {
    return this.#references.ip(remoteAddress);
  }

  authorizeJoin(request: RelayJoinAuthRequest): PublicJoinDecision {
    return this.#credentialService.authorizeJoin(request);
  }
  authorizeP2PSignaling(routeId: unknown, role: unknown): PublicP2PSignalingAuthorization {
    return authorizeControlPlaneP2PSignaling(this.#routes, this.#accounts, this.#devices, this.#now(), routeId, role);
  }

  runRetention(now = this.#now()): RetentionReport {
    requireSafeInteger(now, "now", 0);
    const report = this.#transaction(() =>
      applyRetentionPass(
        {
          retention: this.#retention,
          devices: this.#devices,
          routes: this.#routes,
          credentials: this.#credentials,
          pushCredentials: this.#pushCredentials,
          credentialsByRoute: this.#credentialsByRoute,
          routeIdsByAccount: this.#routeIdsByAccount,
          routeIdsByDevice: this.#routeIdsByDevice,
          deviceIdsByAccount: this.#deviceIdsByAccount,
          audit: this.#audit,
          access: this.#access,
          ipJoinLimiter: this.#ipJoinLimiter,
          accountJoinLimiters: this.#accountJoinLimiters,
          credentialIssueLimiters: this.#credentialIssueLimiters,
          pushStore: this.#pushStore,
          appendAudit: (input) => this.#appendAudit(input),
        },
        now,
      ),
    );
    this.#retentionRuns += 1;
    this.#prunedAudit += report.prunedAudit;
    this.#prunedAccessMetadata += report.prunedAccessMetadata;
    this.#prunedCredentials += report.prunedCredentials;
    this.#prunedPushCredentials += report.prunedPushCredentials;
    this.#prunedRoutes += report.prunedRoutes;
    this.#prunedDevices += report.prunedDevices;
    return report;
  }

  exportState(): PublicRelayStateSnapshot {
    return this.#buildSnapshot(this.#now());
  }

  metrics(): ControlPlaneMetricsSnapshot {
    return buildControlMetrics({
      now: this.#now(),
      exportedAt: this.#now(),
      accounts: this.#accounts,
      devices: this.#devices,
      routes: this.#routes,
      credentials: this.#credentials,
      pushCredentials: this.#pushCredentials,
      audit: this.#audit,
      access: this.#access,
      joins: this.#credentialService.joinCounters(),
      joinIpLimiterKeys: this.#ipJoinLimiter.size(),
      retention: {
        runs: this.#retentionRuns,
        prunedAudit: this.#prunedAudit,
        prunedAccessMetadata: this.#prunedAccessMetadata,
        prunedCredentials: this.#prunedCredentials,
        prunedPushCredentials: this.#prunedPushCredentials,
        prunedRoutes: this.#prunedRoutes,
        prunedDevices: this.#prunedDevices,
      },
      persistenceFailures: this.#persistenceFailures,
    });
  }

  queryAudit(accountId: string, limit = 100): readonly AuditEntry[] {
    this.#requireAccount(accountId);
    const bounded = requireSafeInteger(limit, "limit", 1, 200);
    return this.#audit.queryForAccount(accountId, bounded);
  }

  queryOpsAudit(limit = 100): readonly AuditEntry[] {
    const bounded = requireSafeInteger(limit, "limit", 1, 200);
    return this.#audit.queryRecent(bounded);
  }

  recordOpsAccess(outcome: "allowed" | "denied", reason: string): void {
    const boundedReason = requireBoundedString(reason, "reason", 1, 100);
    this.#transaction(() => {
      this.#appendAudit({
        timestamp: this.#now(),
        accountId: null,
        actor: "ops",
        action: "ops_admin_access",
        result: outcome === "allowed" ? "success" : "denied",
        resourceType: "ops_admin",
        resourceRef: null,
        reason: boundedReason,
      });
    });
  }

  #requireAccount(accountId: string): StoredAccount {
    if (!isValidAccountId(accountId)) {
      throw new PublicRelayError("not_found", "account was not found");
    }
    const account = this.#accounts.get(accountId);
    if (!account) throw new PublicRelayError("not_found", "account was not found");
    return account;
  }

  #requireActiveAccount(accountId: string): StoredAccount {
    const account = this.#requireAccount(accountId);
    if (account.status !== "active") {
      throw new PublicRelayError("account_inactive", "account is not active");
    }
    return account;
  }

  #revokeRouteInternal(
    route: StoredRoute,
    reason: "account_action" | "device_revoked",
    now: number,
  ): void {
    const updated: StoredRoute = Object.freeze({
      ...route,
      status: "revoked",
      revokedAt: now,
      updatedAt: now,
    });
    this.#routes.set(route.routeId, updated);
    this.#appendAudit({
      timestamp: now,
      accountId: route.accountId,
      actor: reason === "device_revoked" ? "system" : "account",
      action: "route_revoked",
      result: "success",
      resourceType: "route",
      resourceRef: this.#references.ref("route", route.routeId),
      reason,
    });
    this.#credentialService.revokeActiveForRoute(
      route.routeId,
      reason === "device_revoked" ? "device_revoked" : "route_revoked",
      now,
    );
    this.#pushStore.invalidateActiveForRoute(
      route.routeId,
      reason === "device_revoked" ? "device_revoked" : "route_revoked",
      now,
    );
  }

  #appendAudit(input: AuditAppendInput): void {
    this.#audit.append(input);
  }

  #transaction<T>(operation: () => T): T {
    const before = this.#buildSnapshot(this.#now());
    let result: T;
    try {
      result = operation();
    } catch (error) {
      this.#hydrateDomain(before);
      throw error;
    }
    if (this.#onPersist) {
      try {
        this.#onPersist(this.#buildSnapshot(this.#now()));
      } catch {
        this.#persistenceFailures += 1;
        this.#hydrateDomain(before);
        throw new PublicRelayError("persistence_failed", "state persistence failed");
      }
    }
    return result;
  }

  #buildSnapshot(exportedAt: number): PublicRelayStateSnapshot {
    return buildPublicRelaySnapshot({
      exportedAt,
      accounts: this.#accounts,
      devices: this.#devices,
      routes: this.#routes,
      credentials: this.#credentials,
      pushCredentials: this.#pushCredentials,
      audit: this.#audit,
      access: this.#access,
    });
  }

  #hydrateDomain(snapshot: PublicRelayStateSnapshot): void {
    const hydrated = hydrateControlState(snapshot, this.#retention);
    this.#accounts = hydrated.accounts;
    this.#devices = hydrated.devices;
    this.#routes = hydrated.routes;
    this.#credentials = hydrated.credentials;
    this.#pushCredentials = hydrated.pushCredentials;
    this.#credentialsByRoute = hydrated.credentialsByRoute;
    this.#deviceIdsByAccount = hydrated.deviceIdsByAccount;
    this.#routeIdsByAccount = hydrated.routeIdsByAccount;
    this.#routeIdsByDevice = hydrated.routeIdsByDevice;
    this.#audit = hydrated.audit;
    this.#access = hydrated.access;
  }
}
