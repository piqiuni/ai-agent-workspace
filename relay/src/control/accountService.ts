import type { AuditAppendInput } from "./audit.js";
import type {
  CreateAccountInput,
  PublicAccountView,
  StoredAccount,
} from "./types.js";
import {
  assertExactKeys,
  generateAccountId,
  generateAdminToken,
  hashAccountAdminToken,
  isRecord,
  resolveAccountQuotas,
  timingSafeHexEqual,
  validateDisplayName,
  PublicRelayError,
} from "./validation.js";

function uniqueAccountId(accounts: ReadonlyMap<string, StoredAccount>): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const value = generateAccountId();
    if (!accounts.has(value)) return value;
  }
  throw new PublicRelayError("internal_error", "could not allocate a unique account ID");
}

export function accountView(account: StoredAccount): PublicAccountView {
  return Object.freeze({
    accountId: account.accountId,
    displayName: account.displayName,
    status: account.status,
    quotas: account.quotas,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
    suspendedAt: account.suspendedAt,
    revokedAt: account.revokedAt,
  });
}

export interface AccountServiceDependencies {
  readonly now: () => number;
  readonly maxAccounts: number;
  readonly accounts: () => Map<string, StoredAccount>;
  readonly deviceIdsByAccount: () => Map<string, Set<string>>;
  readonly routeIdsByAccount: () => Map<string, Set<string>>;
  readonly transaction: <T>(operation: () => T) => T;
  readonly appendAudit: (input: AuditAppendInput) => void;
  readonly reference: (domain: "account", value: string) => string;
  readonly onRevoke?: (accountId: string, now: number) => void;
  readonly onSuspend?: (accountId: string, now: number) => void;
}

export class AccountService {
  readonly #deps: AccountServiceDependencies;

  constructor(deps: AccountServiceDependencies) {
    this.#deps = deps;
  }

  authenticateToken(token: string): PublicAccountView | null {
    if (
      typeof token !== "string" ||
      token.length < 16 ||
      token.length > 512 ||
      !/^[\x21-\x7e]+$/.test(token)
    ) {
      return null;
    }
    const actualHash = hashAccountAdminToken(token);
    let matchedId: string | null = null;
    for (const account of this.#deps.accounts().values()) {
      if (timingSafeHexEqual(account.adminTokenSha256, actualHash) && matchedId === null) {
        matchedId = account.accountId;
      }
    }
    if (matchedId === null) return null;
    const account = this.#deps.accounts().get(matchedId);
    return account ? accountView(account) : null;
  }

  get(accountId: string): PublicAccountView {
    const account = this.#deps.accounts().get(accountId);
    if (!account) throw new PublicRelayError("not_found", "account was not found");
    return accountView(account);
  }

  create(input: CreateAccountInput): {
    readonly account: PublicAccountView;
    readonly adminToken: string;
  } {
    if (!isRecord(input)) throw new PublicRelayError("invalid_request", "account input is required");
    assertExactKeys(input, ["displayName"], ["quotas"], "account");
    const displayName = validateDisplayName(input.displayName);
    const quotas = resolveAccountQuotas(input.quotas);
    const accounts = this.#deps.accounts();
    if (accounts.size >= this.#deps.maxAccounts) {
      throw new PublicRelayError("quota_exceeded", "account capacity has been reached");
    }
    const now = this.#deps.now();
    const accountId = uniqueAccountId(accounts);
    const adminToken = generateAdminToken();
    const stored: StoredAccount = Object.freeze({
      accountId,
      displayName,
      status: "active",
      quotas,
      adminTokenSha256: hashAccountAdminToken(adminToken),
      createdAt: now,
      updatedAt: now,
      suspendedAt: null,
      revokedAt: null,
    });
    return this.#deps.transaction(() => {
      this.#deps.accounts().set(accountId, stored);
      this.#deps.deviceIdsByAccount().set(accountId, new Set());
      this.#deps.routeIdsByAccount().set(accountId, new Set());
      this.#deps.appendAudit({
        timestamp: now,
        accountId,
        actor: "ops",
        action: "account_created",
        result: "success",
        resourceType: "account",
        resourceRef: this.#deps.reference("account", accountId),
      });
      return { account: accountView(stored), adminToken };
    });
  }

  rotateToken(accountId: string): {
    readonly account: PublicAccountView;
    readonly adminToken: string;
  } {
    const account = this.#require(accountId);
    const now = this.#deps.now();
    const adminToken = generateAdminToken();
    const updated: StoredAccount = Object.freeze({
      ...account,
      adminTokenSha256: hashAccountAdminToken(adminToken),
      updatedAt: now,
    });
    return this.#deps.transaction(() => {
      this.#deps.accounts().set(updated.accountId, updated);
      this.#deps.appendAudit({
        timestamp: now,
        accountId: updated.accountId,
        actor: "ops",
        action: "account_token_rotated",
        result: "success",
        resourceType: "account",
        resourceRef: this.#deps.reference("account", updated.accountId),
      });
      return { account: accountView(updated), adminToken };
    });
  }

  suspend(accountId: string): PublicAccountView {
    const account = this.#require(accountId);
    if (account.status === "revoked") {
      throw new PublicRelayError("account_inactive", "account is revoked");
    }
    const now = this.#deps.now();
    if (account.status === "suspended") {
      this.#deps.onSuspend?.(accountId, now);
      return accountView(account);
    }
    const updated: StoredAccount = Object.freeze({
      ...account,
      status: "suspended",
      suspendedAt: now,
      updatedAt: now,
    });
    const suspended = this.#deps.transaction(() => {
      this.#deps.accounts().set(accountId, updated);
      this.#deps.appendAudit({
        timestamp: now,
        accountId,
        actor: "ops",
        action: "account_suspended",
        result: "success",
        resourceType: "account",
        resourceRef: this.#deps.reference("account", accountId),
        reason: "ops_suspend",
      });
      return accountView(updated);
    });
    this.#deps.onSuspend?.(accountId, now);
    return suspended;
  }

  resume(accountId: string): PublicAccountView {
    const account = this.#require(accountId);
    if (account.status === "revoked") {
      throw new PublicRelayError("account_inactive", "account is revoked");
    }
    if (account.status === "active") return accountView(account);
    const now = this.#deps.now();
    const updated: StoredAccount = Object.freeze({
      ...account,
      status: "active",
      suspendedAt: null,
      updatedAt: now,
    });
    return this.#deps.transaction(() => {
      this.#deps.accounts().set(accountId, updated);
      this.#deps.appendAudit({
        timestamp: now,
        accountId,
        actor: "ops",
        action: "account_resumed",
        result: "success",
        resourceType: "account",
        resourceRef: this.#deps.reference("account", accountId),
      });
      return accountView(updated);
    });
  }

  revoke(accountId: string): PublicAccountView {
    const account = this.#require(accountId);
    if (account.status === "revoked") return accountView(account);
    const now = this.#deps.now();
    const updated: StoredAccount = Object.freeze({
      ...account,
      status: "revoked",
      revokedAt: now,
      updatedAt: now,
    });
    return this.#deps.transaction(() => {
      this.#deps.accounts().set(accountId, updated);
      this.#deps.appendAudit({
        timestamp: now,
        accountId,
        actor: "ops",
        action: "account_revoked",
        result: "success",
        resourceType: "account",
        resourceRef: this.#deps.reference("account", accountId),
        reason: "ops_revoke",
      });
      this.#deps.onRevoke?.(accountId, now);
      return accountView(updated);
    });
  }

  #require(accountId: string): StoredAccount {
    const account = this.#deps.accounts().get(accountId);
    if (!account) throw new PublicRelayError("not_found", "account was not found");
    return account;
  }
}
