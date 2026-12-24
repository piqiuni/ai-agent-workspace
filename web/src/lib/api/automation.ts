import { jsonBody, request } from './core';

export type AutomationMentionKind = 'browser' | 'tab' | 'window' | 'screen';

export type AutomationActionKind =
  | 'navigate'
  | 'click'
  | 'type'
  | 'press_key'
  | 'scroll'
  | 'focus_window';

export type DesktopBridgeMode = 'disabled' | 'read-only' | 'approval-gated';

export interface AutomationPolicy {
  readOnlyEnabled: boolean;
  allowScreenshots: boolean;
  actionsEnabled: boolean;
  requireApproval: boolean;
  cdpEndpoint: string;
  desktopBridgeMode: DesktopBridgeMode;
  allowedUrlHosts: string[];
  allowedActionKinds: AutomationActionKind[];
  updatedAt: number;
}

export type AutomationPolicyUpdate = Partial<Omit<AutomationPolicy, 'updatedAt'>>;

export interface AutomationBrowserTab {
  id: string;
  title: string;
  url: string;
  type: string;
  attached: boolean;
}

export interface AutomationDesktopWindow {
  id: string;
  title: string;
  appName: string;
  bounds: { x: number; y: number; width: number; height: number } | null;
  isActive: boolean;
}

export interface AutomationDesktopScreen {
  id: string;
  label: string;
  width: number;
  height: number;
  scaleFactor: number;
  isPrimary: boolean;
}

export interface AutomationDesktopStatus {
  available: boolean;
  backend: 'slipwing' | 'fallback' | 'disabled';
  platform: string;
  reason: string | null;
}

export interface AutomationStatusResponse {
  cdp: {
    endpoint: string;
    available: boolean;
    tabCount: number;
    reason: string | null;
  };
  desktop: AutomationDesktopStatus;
  policy: Pick<
    AutomationPolicy,
    'readOnlyEnabled' | 'allowScreenshots' | 'actionsEnabled' | 'requireApproval' | 'desktopBridgeMode'
  >;
}

export interface AutomationMentionRequest {
  kind: AutomationMentionKind;
  targetId?: string;
  token?: string;
  includeScreenshot?: boolean;
}

export interface AutomationResolvedContextItem {
  ok: boolean;
  kind: AutomationMentionKind;
  token: string;
  targetId: string | null;
  label: string;
  summary: string;
  text: string;
  truncated: boolean;
  screenshot: { mime: 'image/png' | 'image/jpeg'; base64: string; bytes: number } | null;
  source: 'cdp' | 'desktop-slipwing' | 'desktop-fallback' | 'error';
  errorCode: string | null;
  errorMessage: string | null;
}

export interface AutomationApprovalRecord {
  id: string;
  userId: string;
  actionKind: AutomationActionKind;
  targetId: string;
  url: string | null;
  payloadDigest: string;
  summary: string;
  reason: string | null;
  status: 'pending' | 'approved' | 'denied' | 'consumed' | 'expired';
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  consumedAt: number | null;
}

export const automationApi = {
  getAutomationPolicy: (): Promise<{ policy: AutomationPolicy }> =>
    request('/automation/policy'),

  updateAutomationPolicy: (
    patch: AutomationPolicyUpdate,
  ): Promise<{ policy: AutomationPolicy }> =>
    request('/automation/policy', {
      ...jsonBody(patch),
      method: 'PUT',
    }),

  getAutomationStatus: (): Promise<AutomationStatusResponse> =>
    request('/automation/status'),

  listAutomationTabs: (): Promise<{ tabs: AutomationBrowserTab[] }> =>
    request('/automation/browser/tabs'),

  listAutomationWindows: (): Promise<{
    windows: AutomationDesktopWindow[];
    status: AutomationDesktopStatus;
  }> => request('/automation/desktop/windows'),

  listAutomationScreens: (): Promise<{
    screens: AutomationDesktopScreen[];
    status: AutomationDesktopStatus;
  }> => request('/automation/desktop/screens'),

  resolveAutomationContext: (
    mentions: AutomationMentionRequest[],
  ): Promise<{ items: AutomationResolvedContextItem[] }> =>
    request('/automation/context/resolve', jsonBody({ mentions })),

  listAutomationApprovals: (): Promise<{ approvals: AutomationApprovalRecord[] }> =>
    request('/automation/approvals'),

  requestAutomationApproval: (input: {
    actionKind: AutomationActionKind;
    targetId: string;
    url?: string;
    selector?: string;
    text?: string;
    key?: string;
    deltaY?: number;
    reason?: string;
  }): Promise<{ approval: AutomationApprovalRecord }> =>
    request('/automation/approvals', jsonBody(input)),

  decideAutomationApproval: (
    approvalId: string,
    decision: 'approve' | 'deny',
  ): Promise<{ approval: AutomationApprovalRecord }> =>
    request(`/automation/approvals/${encodeURIComponent(approvalId)}/${decision}`, jsonBody({})),

  executeAutomationAction: (input: {
    actionKind: AutomationActionKind;
    targetId: string;
    url?: string;
    selector?: string;
    text?: string;
    key?: string;
    deltaY?: number;
    approvalId?: string;
  }): Promise<{
    result: {
      ok: boolean;
      actionKind: AutomationActionKind;
      targetId: string;
      source: 'cdp' | 'desktop-slipwing';
      detail: string;
      approvalId: string | null;
    };
  }> => request('/automation/actions/execute', jsonBody(input)),
};
