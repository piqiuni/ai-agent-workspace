import type { MobileAuthContext } from "../protocol/types.js";

export type MobileInboxAction = "approve" | "deny" | "respond" | "select";
export type MobileInboxKind =
  | "approval"
  | "user-input"
  | "failure"
  | "completion"
  | "unknown";
export type MobileInboxStatus = "open" | "expired";

export interface MobileInboxWireOption {
  readonly id: string;
  readonly label: string;
}

export interface MobileInboxPermissionOption {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly scope: "once" | "session" | "persistent" | "unknown";
}

export type MobileInboxWireField =
  | {
      readonly id: string;
      readonly label: string;
      readonly type: "text" | "textarea";
      readonly required: boolean;
      readonly maxLength: number;
      readonly secret?: true;
    }
  | {
      readonly id: string;
      readonly label: string;
      readonly type: "select" | "multiselect";
      readonly required: boolean;
      readonly options: readonly MobileInboxWireOption[];
    }
  | {
      readonly id: string;
      readonly label: string;
      readonly type: "boolean";
      readonly required: boolean;
    };

export interface MobileInboxWireItem {
  readonly id: string;
  readonly kind: MobileInboxKind;
  readonly title: string;
  readonly summary: string;
  readonly sessionId: string | null;
  readonly workspaceLabel: string;
  readonly hostLabel: string;
  readonly createdAt: number;
  readonly expiresAt: number | null;
  readonly severity: "normal" | "warning" | "danger";
  readonly allowedActions: readonly MobileInboxAction[];
  readonly requiresConfirmation: boolean;
  readonly revision: number;
  readonly status: MobileInboxStatus;
  readonly form: readonly MobileInboxWireField[];
  readonly permissionOptions?: readonly MobileInboxPermissionOption[];
}

export interface MobileInboxSnapshot {
  readonly items: readonly MobileInboxWireItem[];
  readonly authoritative: boolean;
}

export interface MobileInboxDecisionInput {
  readonly itemId: string;
  readonly expectedRevision: number;
  readonly decision: "approve" | "deny" | "select";
  readonly optionId?: string;
}

export interface MobileInboxRespondInput {
  readonly itemId: string;
  readonly expectedRevision: number;
  readonly values: Readonly<Record<string, unknown>>;
}

export type MobileInboxWriteResult =
  | { readonly kind: "accepted"; readonly itemId: string }
  | { readonly kind: "outcome_unknown"; readonly itemId: string };

export type MobileInboxAuthorityErrorCode =
  | "not_found"
  | "conflict"
  | "forbidden"
  | "invalid_params"
  | "unsupported"
  | "host_offline";

export class MobileInboxAuthorityError extends Error {
  constructor(readonly code: MobileInboxAuthorityErrorCode) {
    super(code);
    this.name = "MobileInboxAuthorityError";
  }
}

export interface MobileInboxAuthority {
  readSnapshot(
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileInboxSnapshot>;
  decide(
    input: MobileInboxDecisionInput,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileInboxWriteResult>;
  respond(
    input: MobileInboxRespondInput,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileInboxWriteResult>;
}
