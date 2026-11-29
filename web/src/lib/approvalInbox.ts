import type { Host, PendingRequest, RequestsResponse } from './api';

const APPROVAL_METHODS: Record<string, ApprovalInboxKind> = {
  'item/commandExecution/requestApproval': 'command',
  'item/fileChange/requestApproval': 'file-change',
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

export interface ApprovalInboxScan {
  host: Host;
  requests: PendingRequest[];
  /** Empty/absent when the scan succeeded. */
  error?: string | null;
}

export interface ApprovalInbox {
  items: ApprovalInboxItem[];
  problems: ApprovalInboxHostProblem[];
  scannedHosts: number;
  /** Pending requests the inbox does not render (other kinds or unroutable). */
  otherRequests: number;
}

/**
 * Interpret a Hub snapshot. Only a live connection with an online Host counts
 * as a successful scan; a stale `online` label with no transport is unknown and
 * must never carry earlier approvals forward.
 */
export function scanApprovalRequests(
  host: Host,
  snapshot: RequestsResponse,
): ApprovalInboxScan {
  if (!snapshot.connected) {
    const hostStatus = snapshot.hostStatus === 'online' ? 'unknown' : snapshot.hostStatus;
    return {
      host: hostStatus === host.status ? host : { ...host, status: hostStatus },
      requests: [],
      error:
        hostStatus === 'unknown'
          ? 'Host connection is not observed; approval status is unknown.'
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
    error: null,
  };
}

export function approvalInboxEmptyMessage(
  inbox: ApprovalInbox | null,
  failed: boolean,
): string {
  if (!inbox) return failed ? 'Approval status is unavailable' : 'Checking hosts';
  if (inbox.scannedHosts === 0 && inbox.problems.length === 0) {
    return 'No enabled Hosts to check';
  }
  if (inbox.scannedHosts === 0) return 'Approval status is unavailable';
  if (inbox.otherRequests > 0) return 'No supported approvals to list';
  if (inbox.problems.length > 0) return 'No approvals found on available Hosts';
  return 'No pending approvals';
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

function hostUnavailableMessage(host: Host): string {
  switch (host.status) {
    case 'offline':
      return 'Host is offline; approval status is unknown.';
    case 'auth-required':
      return 'Host requires authentication; approval status is unknown.';
    case 'disabled':
      return 'Host is disabled; approval status is unknown.';
    default:
      return 'Host has not been observed online; approval status is unknown.';
  }
}

/**
 * Flatten read-only pending approvals across Hosts. Disabled Hosts are skipped
 * without a request; Hosts that could not be scanned are reported separately so
 * an unreachable machine never looks like "nothing to do".
 */
export function buildApprovalInbox(scans: ApprovalInboxScan[]): ApprovalInbox {
  const items: ApprovalInboxItem[] = [];
  const problems: ApprovalInboxHostProblem[] = [];
  let scannedHosts = 0;
  let otherRequests = 0;

  for (const scan of scans) {
    if (scan.host.enabled === false) continue;
    if (scan.error || scan.host.status !== 'online') {
      problems.push({
        hostId: scan.host.id,
        hostName: scan.host.name,
        hostStatus: scan.host.status,
        message: scan.error || hostUnavailableMessage(scan.host),
      });
      continue;
    }
    scannedHosts += 1;
    for (const request of scan.requests) {
      const item = approvalInboxItem(scan.host, request);
      if (item) items.push(item);
      else otherRequests += 1;
    }
  }

  items.sort(
    (a, b) =>
      (b.requestedAt ?? 0) - (a.requestedAt ?? 0) ||
      a.hostName.localeCompare(b.hostName) ||
      a.requestId.localeCompare(b.requestId),
  );
  problems.sort((a, b) => a.hostName.localeCompare(b.hostName));

  return { items, problems, scannedHosts, otherRequests };
}
