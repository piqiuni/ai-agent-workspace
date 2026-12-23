import type {
  InboxFormField,
  InboxFormValue,
  InboxGatewayClient,
  InboxListSnapshot,
  InboxPermissionOption,
  InboxReceipt,
  InboxSelectOption,
  MobileInboxItem,
} from './types';

const ACTIONS = new Set(['approve', 'deny', 'respond', 'select']);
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

function allowedKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(value);
  const allowed = new Set([...required, ...optional]);
  return (
    required.every((key) => Object.hasOwn(value, key)) &&
    keys.every((key) => allowed.has(key))
  );
}

function safeText(value: unknown, max = 256): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= max &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function parseOption(value: unknown): string | InboxSelectOption | null {
  if (safeText(value, 120)) return value;
  if (
    !isRecord(value) ||
    !exactKeys(value, ['id', 'label']) ||
    !safeText(value.id, 160) ||
    !safeText(value.label, 160)
  ) {
    return null;
  }
  return Object.freeze({ id: value.id, label: value.label });
}

const PERMISSION_OPTION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const PERMISSION_OPTION_KIND = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const PERMISSION_SCOPES = new Set(['once', 'session', 'persistent', 'unknown']);

function parsePermissionOptions(value: unknown): readonly InboxPermissionOption[] | null {
  if (!Array.isArray(value) || value.length > 20) return null;
  const options: InboxPermissionOption[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      !exactKeys(entry, ['id', 'name', 'kind', 'scope']) ||
      typeof entry.id !== 'string' ||
      !PERMISSION_OPTION_ID.test(entry.id) ||
      seen.has(entry.id) ||
      !safeText(entry.name, 160) ||
      typeof entry.kind !== 'string' ||
      !PERMISSION_OPTION_KIND.test(entry.kind) ||
      !PERMISSION_SCOPES.has(entry.scope as string)
    ) {
      return null;
    }
    seen.add(entry.id);
    options.push(
      Object.freeze({
        id: entry.id,
        name: entry.name,
        kind: entry.kind,
        scope: entry.scope as InboxPermissionOption['scope'],
      }),
    );
  }
  return Object.freeze(options);
}

function parseField(value: unknown): InboxFormField | null {
  if (!isRecord(value) || !safeText(value.id, 160) || !safeText(value.label, 160)) return null;
  if (typeof value.required !== 'boolean') return null;
  if (value.type === 'text' || value.type === 'textarea') {
    if (
      !allowedKeys(
        value,
        ['id', 'label', 'type', 'required', 'maxLength'],
        ['secret'],
      ) ||
      typeof value.maxLength !== 'number' ||
      !Number.isSafeInteger(value.maxLength) ||
      value.maxLength < 1 ||
      value.maxLength > 20_000 ||
      (value.secret !== undefined && typeof value.secret !== 'boolean')
    ) {
      return null;
    }
    return Object.freeze({
      id: value.id,
      label: value.label,
      type: value.type,
      required: value.required,
      maxLength: value.maxLength,
      ...(value.secret === true ? { secret: true } : {}),
    });
  }
  if (value.type === 'select' || value.type === 'multiselect') {
    if (
      !exactKeys(value, ['id', 'label', 'type', 'required', 'options']) ||
      !Array.isArray(value.options) ||
      value.options.length < 1 ||
      value.options.length > 100 ||
      value.options.some((entry) => !parseOption(entry))
    ) {
      return null;
    }
    const options = value.options.map(parseOption) as Array<string | InboxSelectOption>;
    const ids = options.map((option) => (typeof option === 'string' ? option : option.id));
    if (new Set(ids).size !== ids.length) return null;
    return Object.freeze({
      id: value.id,
      label: value.label,
      type: value.type,
      required: value.required,
      options: Object.freeze(options),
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
    !allowedKeys(value, [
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
    ], ['permissionOptions']) ||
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
  const permissionOptions =
    value.permissionOptions === undefined
      ? []
      : parsePermissionOptions(value.permissionOptions);
  if (!permissionOptions) return null;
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
    ...(permissionOptions.length > 0
      ? { permissionOptions: Object.freeze(permissionOptions) }
      : {}),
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

export function validateInboxSnapshot(value: unknown): InboxListSnapshot | null {
  if (
    isRecord(value) &&
    exactKeys(value, ['items', 'authoritative']) &&
    typeof value.authoritative === 'boolean'
  ) {
    const items = validateInboxItems(value.items);
    if (!items) return null;
    return Object.freeze({ items, authoritative: value.authoritative });
  }
  const items = validateInboxItems(value);
  return items ? Object.freeze({ items, authoritative: true }) : null;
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

const OPERATION_RECEIPT_KEYS = [
  'operationId',
  'method',
  'state',
  'fingerprintMatched',
  'safeToResendSameOperationId',
  'resultRef',
  'error',
  'settledAt',
] as const;

export function validateInboxOperationReceipt(
  value: unknown,
  expected: {
    readonly operationId: string;
    readonly method: 'inbox.decide' | 'inbox.respond';
    readonly itemId: string;
    readonly expectedRevision: number;
  },
): InboxReceipt | null {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !(OPERATION_RECEIPT_KEYS as readonly string[]).includes(key)) ||
    value.operationId !== expected.operationId ||
    value.method !== expected.method ||
    value.fingerprintMatched !== true ||
    value.safeToResendSameOperationId !== false ||
    !['accepted', 'completed', 'rejected', 'outcome_unknown', 'in_progress'].includes(
      value.state as string,
    ) ||
    (value.settledAt !== undefined &&
      (typeof value.settledAt !== 'number' ||
        !Number.isSafeInteger(value.settledAt) ||
        value.settledAt < 1))
  ) {
    return null;
  }
  if (
    value.resultRef !== undefined &&
    (!isRecord(value.resultRef) ||
      !exactKeys(value.resultRef, ['kind', 'id']) ||
      value.resultRef.kind !== 'inbox-item' ||
      value.resultRef.id !== expected.itemId)
  ) {
    return null;
  }
  if (value.error !== undefined && !isRecord(value.error)) return null;
  const state = value.state as string;
  if (state === 'completed' || state === 'accepted') {
    if (value.resultRef === undefined || value.error !== undefined) return null;
    return Object.freeze({
      operationId: expected.operationId,
      itemId: expected.itemId,
      revision: expected.expectedRevision,
      status: 'resolved',
    });
  }
  if (state === 'rejected') {
    return Object.freeze({
      operationId: expected.operationId,
      itemId: expected.itemId,
      revision: expected.expectedRevision,
      status: 'rejected',
    });
  }
  if (
    state === 'outcome_unknown' &&
    isRecord(value.error) &&
    value.error.safeToRetrySameOperation === true
  ) {
    return null;
  }
  return Object.freeze({
    operationId: expected.operationId,
    itemId: expected.itemId,
    revision: expected.expectedRevision,
    status: 'outcome_unknown',
  });
}

function optionIds(field: Extract<InboxFormField, { readonly options: unknown }>): string[] {
  return field.options.map((option) => (typeof option === 'string' ? option : option.id));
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
      continue;
    }
    if (field.type === 'select') {
      if (typeof value !== 'string' || !optionIds(field).includes(value)) return false;
      continue;
    }
    if (field.type === 'multiselect') {
      if (
        !Array.isArray(value) ||
        value.some((entry) => typeof entry !== 'string') ||
        new Set(value).size !== value.length
      ) {
        return false;
      }
      const allowed = new Set(optionIds(field));
      if (value.some((entry) => !allowed.has(entry))) return false;
      if (field.required && value.length === 0) return false;
      continue;
    }
    if (field.type !== 'text' && field.type !== 'textarea') return false;
    if (typeof value !== 'string') return false;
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
