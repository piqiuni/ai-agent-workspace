export type InboxItemKind =
  | 'approval'
  | 'user-input'
  | 'failure'
  | 'completion'
  | 'unknown';

export type InboxItemStatus =
  | 'open'
  | 'acting'
  | 'resolved'
  | 'expired'
  | 'outcome_unknown';

export type InboxAction = 'approve' | 'deny' | 'respond';

export type InboxFormField =
  | {
      readonly id: string;
      readonly label: string;
      readonly type: 'text' | 'textarea';
      readonly required: boolean;
      readonly maxLength: number;
    }
  | {
      readonly id: string;
      readonly label: string;
      readonly type: 'select';
      readonly required: boolean;
      readonly options: readonly string[];
    }
  | {
      readonly id: string;
      readonly label: string;
      readonly type: 'boolean';
      readonly required: boolean;
    };

export interface MobileInboxItem {
  readonly id: string;
  readonly kind: InboxItemKind;
  readonly title: string;
  readonly summary: string;
  readonly sessionId: string | null;
  readonly workspaceLabel: string;
  readonly hostLabel: string;
  readonly createdAt: number;
  readonly expiresAt: number | null;
  readonly severity: 'normal' | 'warning' | 'danger';
  readonly allowedActions: readonly InboxAction[];
  readonly requiresConfirmation: boolean;
  readonly revision: number;
  readonly status: InboxItemStatus;
  readonly form: readonly InboxFormField[];
}

export type InboxFormValue = string | boolean;

export interface InboxSubmission {
  readonly operationId: string;
  readonly itemId: string;
  readonly expectedRevision: number;
  readonly action: InboxAction;
  readonly values: Readonly<Record<string, InboxFormValue>>;
  readonly confirmationEvidence: string | null;
}

export interface InboxReceipt {
  readonly operationId: string;
  readonly itemId: string;
  readonly revision: number;
  readonly status: 'resolved' | 'rejected' | 'expired' | 'outcome_unknown';
}

export interface InboxConfirmationDecision {
  readonly approved: boolean;
  readonly evidence: string | null;
}

export interface InboxConfirmationProvider {
  confirm(input: {
    readonly itemId: string;
    readonly itemTitle: string;
    readonly action: InboxAction;
    readonly operationId: string;
    readonly risk: 'normal' | 'high';
  }): Promise<InboxConfirmationDecision>;
}

export interface InboxGatewayClient {
  list(input: { readonly now: number }): Promise<readonly MobileInboxItem[]>;
  submit(input: InboxSubmission): Promise<InboxReceipt>;
}

export type InboxPhase =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'offline'
  | 'error'
  | 'disposed';

export interface InboxState {
  readonly phase: InboxPhase;
  readonly items: readonly MobileInboxItem[];
  readonly actingItemId: string | null;
  readonly errorCode: string | null;
  readonly revision: number;
}

export type InboxItemGuardStatus = 'resolved' | 'expired' | 'outcome_unknown';

export interface InboxItemGuard {
  readonly itemId: string;
  readonly operationId: string;
  readonly revision: number;
  readonly status: InboxItemGuardStatus;
}

export interface InboxRecoveryStore {
  read(): readonly InboxItemGuard[];
  write(guards: readonly InboxItemGuard[]): void;
}

export interface InboxActionResult {
  readonly ok: boolean;
  readonly itemId: string;
  readonly warning?: 'inbox_recovery_unavailable';
  readonly reason?:
    | 'item_missing'
    | 'item_not_open'
    | 'expired'
    | 'action_not_allowed'
    | 'form_invalid'
    | 'confirmation_denied'
    | 'confirmation_unavailable'
    | 'offline'
    | 'recovery_unavailable'
    | 'snapshot_invalid'
    | 'operation_conflict'
    | 'gateway_rejected'
    | 'outcome_unknown';
}

export const EMPTY_INBOX_STATE: InboxState = Object.freeze({
  phase: 'idle',
  items: Object.freeze([]),
  actingItemId: null,
  errorCode: null,
  revision: 0,
});
