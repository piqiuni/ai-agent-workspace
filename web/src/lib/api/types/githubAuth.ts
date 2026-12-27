import type { User } from './auth';

export interface GitHubLinkedAccount {
  githubUserId: string;
  login: string;
  name: string | null;
  avatarUrl: string | null;
  linkedAt: number;
}

export type GitHubClientIdSource = 'db' | 'env' | 'default' | 'none';

export interface GitHubCliStatusResponse {
  available: boolean;
  authenticated: boolean;
  username: string | null;
}

export interface GitHubAuthStatusResponse {
  configured: boolean;
  deviceFlowEnabled: boolean;
  oauthFlowEnabled: boolean;
  clientIdSource?: GitHubClientIdSource;
  clientId?: string;
  callbackUrl?: string;
  linkedAccount?: GitHubLinkedAccount | null;
}

export interface GitHubAuthConfigUpdateRequest {
  clientId: string;
  publicCallbackUrl?: string;
}

export interface GitHubAuthConfigUpdateResponse {
  ok: boolean;
  configured: boolean;
  deviceFlowEnabled: boolean;
  oauthFlowEnabled: boolean;
  clientIdSource?: GitHubClientIdSource;
  clientId: string;
  callbackUrl: string;
}

export interface GitHubDeviceStartResponse {
  flowId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export type GitHubDeviceFlowMode = 'login' | 'link';

export type GitHubDevicePollResponse =
  | { status: 'pending'; interval: number }
  | { status: 'slow_down'; interval: number }
  | { status: 'expired' }
  | { status: 'denied' }
  | { status: 'linked'; linkedAccount: GitHubLinkedAccount }
  | { status: 'authenticated'; user: User; linkedAccount: GitHubLinkedAccount };

export interface GitHubOAuthStartResponse {
  authorizeUrl: string;
  expiresIn: number;
}
