import type {
  Host,
  PendingRequest,
  RequestsResponse,
  RequestInventory,
} from './api';
import '../i18n/dialogCatalogs';
import type { Translator } from '../i18n/store';

const APPROVAL_METHODS: Record<string, ApprovalInboxKind> = {
  'item/commandExecution/requestApproval': 'command',
  'item/fileChange/requestApproval': 'file-change',
  'session/request_permission': 'command',
};

export type ApprovalInboxKind = 'command' | 'file-change';

export interface ApprovalInboxItem {
  /** Host + request identity; never reused across Hosts. */
  key: string;
  hostId: string;
  hostName: string;
  hostStatus: Host['status'];
  requestId: string;
  method: string;
  kind: ApprovalInboxKind;
  threadId: string;
  /** Provider-supplied reason/grant root, when the request carries one. */
  summary: string | null;
  turnId: string | null;
  itemId: string | null;
  requestedAt: number | null;
}

export interface ApprovalInboxHostProblem {
  hostId: string;
  hostName: string;
  hostStatus: Host['status'];
  message: string;
}

export interface ApprovalInboxOtherItem {
  key: string;
  hostId: string;
  hostName: string;
  hostStatus: Host['status'];
  requestId: string;
  method: string;
  category: string;
  threadId: string | null;
  requestedAt: number | null;
}

export interface ApprovalInboxScan {
  host: Host;
  requests: PendingRequest[];
  inventory?: RequestInventory | null;
  /** Empty/absent when the scan succeeded. */
  error?: string | null;
}

export interface ApprovalInbox {
  items: ApprovalInboxItem[];
  problems: ApprovalInboxHostProblem[];
  scannedHosts: number;
  /** Pending requests the inbox does not render (other kinds or unroutable). */
  otherRequests: number;
  /** Read-only rows for every request not listed as a supported approval. */
  otherItems: ApprovalInboxOtherItem[];
}

/**
 * Interpret a Hub snapshot. Only a live connection with an online Host counts
 * as a successful scan; a stale `online` label with no transport is unknown and
 * must never carry earlier approvals forward.
 */
export function scanApprovalRequests(
  host: Host,
  snapshot: RequestsResponse,
  t?: Translator['t'],
): ApprovalInboxScan {
  if (!snapshot.connected) {
    const hostStatus = snapshot.hostStatus === 'online' ? 'unknown' : snapshot.hostStatus;
    return {
      host: hostStatus === host.status ? host : { ...host, status: hostStatus },
      requests: [],
      error:
        hostStatus === 'unknown'
          ? t
            ? t('dialog.approval.scanUnobserved')
            : 'Host connection is not observed; approval status is unknown.'
          : null,
    };
  }
  if (snapshot.hostStatus !== 'online') {
    return {
      host: { ...host, status: snapshot.hostStatus },
      requests: [],
      error: null,
    };
  }
  return {
    host: host.status === 'online' ? host : { ...host, status: 'online' },
    requests: snapshot.requests,
    inventory: snapshot.inventory ?? null,
    error: null,
  };
}

export function approvalInboxEmptyMessage(
  inbox: ApprovalInbox | null,
  failed: boolean,
  t?: Translator['t'],
): string {
  const unavailable = t
    ? t('dialog.approval.emptyUnavailable')
    : 'Approval status is unavailable';
  if (!inbox) {
    return failed ? unavailable : t ? t('dialog.approval.emptyChecking') : 'Checking hosts';
  }
  if (inbox.scannedHosts === 0 && inbox.problems.length === 0) {
    return t ? t('dialog.approval.emptyNoHosts') : 'No enabled Hosts to check';
  }
  if (inbox.scannedHosts === 0) return unavailable;
  if (inbox.otherRequests > 0) {
    return t ? t('dialog.approval.emptyNoSupported') : 'No supported approvals to list';
  }
  if (inbox.problems.length > 0) {
    return t ? t('dialog.approval.emptyNoAvailable') : 'No approvals found on available Hosts';
  }
  return t ? t('dialog.approval.emptyNone') : 'No pending approvals';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function readString(
  record: Record<string, unknown> | null,
  key: string,
): string | null {
  const value = record?.[key];
  return typeof value === 'string' && value.trim() ? value : null;
}

export function approvalInboxKind(method: string): ApprovalInboxKind | null {
  return APPROVAL_METHODS[method] ?? null;
}

/**
 * Only command and file-change approvals are actionable in a session today.
 * A request without a thread ID cannot be routed to its session, so it is left
 * out instead of becoming a blind decision shortcut.
 */
export function approvalInboxItem(
  host: Host,
  request: PendingRequest,
): ApprovalInboxItem | null {
  const kind = approvalInboxKind(request.method);
  if (!kind) return null;
  if (request.id === null || request.id === undefined) return null;
  const params = asRecord(request.params);
  const threadId = readString(params, 'threadId');
  if (!threadId) return null;
  const requestedAt =
    typeof request.at === 'number' && Number.isFinite(request.at)
      ? request.at
      : null;
  return {
    key: `${host.id}:${String(request.id)}`,
    hostId: host.id,
    hostName: host.name,
    hostStatus: host.status,
    requestId: String(request.id),
    method: request.method,
    kind,
    threadId,
    summary: readString(params, 'reason') ?? readString(params, 'grantRoot'),
    turnId: readString(params, 'turnId'),
    itemId: readString(params, 'itemId'),
    requestedAt,
  };
}

function otherRequestItem(
  host: Host,
  request: PendingRequest,
  inventory: RequestInventory | null,
): ApprovalInboxOtherItem | null {
  if (request.id === null || request.id === undefined) return null;
  const requestId = String(request.id);
  const params = asRecord(request.params);
  const inventoryItem = inventory?.items.find((entry) => entry.id === requestId);
  return {
    key: `${host.id}:${requestId}`,
    hostId: host.id,
    hostName: host.name,
    hostStatus: host.status,
    requestId,
    method: request.method,
    category: inventoryItem?.category ?? (approvalInboxKind(request.method) ? 'approval' : 'other'),
    threadId: readString(params, 'threadId'),
    requestedAt:
      typeof request.at === 'number' && Number.isFinite(request.at)
        ? request.at
        : null,
  };
}

function hostUnavailableMessage(host: Host, t?: Translator['t']): string {
  if (host.errorKind === 'host-key') {
    return t
      ? t('dialog.approval.hostProblemHostKey')
      : 'SSH host key verification failed; verify the host key. Approval status is unknown.';
  }
  switch (host.status) {
    case 'offline':
      return t
        ? t('dialog.approval.hostProblemOffline')
        : 'Host is offline; approval status is unknown.';
    case 'auth-required':
      return t
        ? t('dialog.approval.hostProblemAuthRequired')
        : 'Host requires authentication; approval status is unknown.';
    case 'disabled':
      return t
        ? t('dialog.approval.hostProblemDisabled')
        : 'Host is disabled; approval status is unknown.';
    default:
      return t
        ? t('dialog.approval.hostProblemUnobserved')
        : 'Host has not been observed online; approval status is unknown.';
  }
}

/**
 * Flatten read-only pending approvals across Hosts. Disabled Hosts are skipped
 * without a request; Hosts that could not be scanned are reported separately so
 * an unreachable machine never looks like "nothing to do".
 */
export function buildApprovalInbox(
  scans: ApprovalInboxScan[],
  t?: Translator['t'],
): ApprovalInbox {
  const items: ApprovalInboxItem[] = [];
  const otherItems: ApprovalInboxOtherItem[] = [];
  const problems: ApprovalInboxHostProblem[] = [];
  let scannedHosts = 0;

  for (const scan of scans) {
    if (scan.host.enabled === false) continue;
    if (scan.error || scan.host.status !== 'online') {
      problems.push({
        hostId: scan.host.id,
        hostName: scan.host.name,
        hostStatus: scan.host.status,
        message: scan.error || hostUnavailableMessage(scan.host, t),
      });
      continue;
    }
    scannedHosts += 1;
    for (const request of scan.requests) {
      const item = approvalInboxItem(scan.host, request);
      if (item) items.push(item);
      else {
        const other = otherRequestItem(scan.host, request, scan.inventory ?? null);
        if (other) otherItems.push(other);
      }
    }
  }

  items.sort(
    (a, b) =>
      (b.requestedAt ?? 0) - (a.requestedAt ?? 0) ||
      a.hostName.localeCompare(b.hostName) ||
      a.requestId.localeCompare(b.requestId),
  );
  otherItems.sort(
    (a, b) =>
      (b.requestedAt ?? 0) - (a.requestedAt ?? 0) ||
      a.hostName.localeCompare(b.hostName) ||
      a.method.localeCompare(b.method) ||
      a.requestId.localeCompare(b.requestId),
  );
  problems.sort((a, b) => a.hostName.localeCompare(b.hostName));

  return {
    items,
    problems,
    scannedHosts,
    otherRequests: otherItems.length,
    otherItems,
  };
}
