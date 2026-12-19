import type {
  InboxFormField,
  InboxFormValue,
  InboxGatewayClient,
  InboxReceipt,
  MobileInboxItem,
} from './types';

const ACTIONS = new Set(['approve', 'deny', 'respond']);
const KINDS = new Set(['approval', 'user-input', 'failure', 'completion', 'unknown']);
const STATUSES = new Set(['open', 'acting', 'resolved', 'expired', 'outcome_unknown']);
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === allowed.length && keys.every((key) => allowed.includes(key));
}

function safeText(value: unknown, max = 256): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= max &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function parseField(value: unknown): InboxFormField | null {
  if (!isRecord(value) || !safeText(value.id, 80) || !safeText(value.label, 160)) return null;
  if (typeof value.required !== 'boolean') return null;
  if (value.type === 'text' || value.type === 'textarea') {
    if (
      !exactKeys(value, ['id', 'label', 'type', 'required', 'maxLength']) ||
      typeof value.maxLength !== 'number' ||
      !Number.isSafeInteger(value.maxLength) ||
      value.maxLength < 1 ||
      value.maxLength > 20_000
    ) {
      return null;
    }
    return Object.freeze({
      id: value.id,
      label: value.label,
      type: value.type,
      required: value.required,
      maxLength: value.maxLength,
    });
  }
  if (value.type === 'select') {
    if (
      !exactKeys(value, ['id', 'label', 'type', 'required', 'options']) ||
      !Array.isArray(value.options) ||
      value.options.length < 1 ||
      value.options.length > 100 ||
      value.options.some((entry) => !safeText(entry, 120))
    ) {
      return null;
    }
    return Object.freeze({
      id: value.id,
      label: value.label,
      type: value.type,
      required: value.required,
      options: Object.freeze([...(value.options as string[])]),
    });
  }
  if (value.type === 'boolean') {
    if (!exactKeys(value, ['id', 'label', 'type', 'required'])) return null;
    return Object.freeze({
      id: value.id,
      label: value.label,
      type: value.type,
      required: value.required,
    });
  }
  return null;
}

function parseItem(value: unknown): MobileInboxItem | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'id',
      'kind',
      'title',
      'summary',
      'sessionId',
      'workspaceLabel',
      'hostLabel',
      'createdAt',
      'expiresAt',
      'severity',
      'allowedActions',
      'requiresConfirmation',
      'revision',
      'status',
      'form',
    ]) ||
    !safeText(value.id) ||
    !KINDS.has(value.kind as string) ||
    !safeText(value.title, 300) ||
    !safeText(value.summary, 4_000) ||
    !(value.sessionId === null || safeText(value.sessionId)) ||
    !safeText(value.workspaceLabel, 400) ||
    !safeText(value.hostLabel, 200) ||
    typeof value.createdAt !== 'number' ||
    !Number.isSafeInteger(value.createdAt) ||
    value.createdAt < 0 ||
    !(
      value.expiresAt === null ||
      (typeof value.expiresAt === 'number' &&
        Number.isSafeInteger(value.expiresAt) &&
        value.expiresAt > value.createdAt)
    ) ||
    (value.severity !== 'normal' && value.severity !== 'warning' && value.severity !== 'danger') ||
    !Array.isArray(value.allowedActions) ||
    value.allowedActions.some((action) => !ACTIONS.has(action as string)) ||
    new Set(value.allowedActions).size !== value.allowedActions.length ||
    typeof value.requiresConfirmation !== 'boolean' ||
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    !STATUSES.has(value.status as string) ||
    !Array.isArray(value.form) ||
    value.form.length > 32
  ) {
    return null;
  }
  const form = value.form.map(parseField);
  if (form.some((field) => !field)) return null;
  const parsedForm = form as InboxFormField[];
  if (new Set(parsedForm.map((field) => field.id)).size !== parsedForm.length) return null;
  return Object.freeze({
    id: value.id,
    kind: value.kind as MobileInboxItem['kind'],
    title: value.title,
    summary: value.summary,
    sessionId: value.sessionId as string | null,
    workspaceLabel: value.workspaceLabel,
    hostLabel: value.hostLabel,
    createdAt: value.createdAt,
    expiresAt: value.expiresAt as number | null,
    severity: value.severity,
    allowedActions: Object.freeze([...(value.allowedActions as MobileInboxItem['allowedActions'])]),
    requiresConfirmation: value.requiresConfirmation,
    revision: value.revision,
    status: value.status as MobileInboxItem['status'],
    form: Object.freeze(parsedForm),
  });
}

export function validateInboxItems(value: unknown): readonly MobileInboxItem[] | null {
  if (!Array.isArray(value) || value.length > 500) return null;
  const items = value.map(parseItem);
  if (items.some((item) => !item)) return null;
  const parsed = items as MobileInboxItem[];
  if (new Set(parsed.map((item) => item.id)).size !== parsed.length) return null;
  return Object.freeze(parsed);
}

export function validateInboxReceipt(value: unknown, expected: {
  readonly operationId: string;
  readonly itemId: string;
  readonly minimumRevision: number;
}): InboxReceipt | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['operationId', 'itemId', 'revision', 'status']) ||
    value.operationId !== expected.operationId ||
    value.itemId !== expected.itemId ||
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < expected.minimumRevision ||
    !['resolved', 'rejected', 'expired', 'outcome_unknown'].includes(value.status as string)
  ) {
    return null;
  }
  return Object.freeze({
    operationId: value.operationId,
    itemId: value.itemId,
    revision: value.revision,
    status: value.status as InboxReceipt['status'],
  });
}

export function validateInboxForm(
  fields: readonly InboxFormField[],
  values: Readonly<Record<string, InboxFormValue>>,
): boolean {
  const known = new Set(fields.map((field) => field.id));
  if (Object.keys(values).some((key) => !known.has(key))) return false;
  for (const field of fields) {
    const value = values[field.id];
    if (value === undefined) {
      if (field.required) return false;
      continue;
    }
    if (field.type === 'boolean') {
      if (typeof value !== 'boolean') return false;
      if (field.required && value !== true) return false;
      continue;
    }
    if (typeof value !== 'string') return false;
    if (field.type === 'select') {
      if (!field.options.includes(value)) return false;
      continue;
    }
    if (value.length > field.maxLength) return false;
    if (field.required && value.trim().length === 0) return false;
    if (field.type === 'text' && /[\u0000-\u001f\u007f]/.test(value)) return false;
    if (
      field.type === 'textarea' &&
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
    ) {
      return false;
    }
  }
  return true;
}

export function isInboxOperationId(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

export function isInboxGatewayClient(value: unknown): value is InboxGatewayClient {
  return (
    isRecord(value) &&
    typeof value.list === 'function' &&
    typeof value.submit === 'function'
  );
}
