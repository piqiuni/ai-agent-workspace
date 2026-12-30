export type UserRole = 'admin' | 'user' | string;
export type AuthMode = 'local-owner' | 'session';

export interface User {
  id: string;
  username: string;
  role: UserRole;
  createdAt?: number;
  authMode?: AuthMode;
}

export interface MeResponse {
  user: User;
  authMode?: AuthMode;
}

export interface SetupStatus {
  required: boolean;
  localOwnerMode?: boolean;
}

export interface UsersResponse {
  users: User[];
}

export interface AgentInfo {
  id: string;
  name: string;
  online: boolean;
  createdAt: number;
  lastSeenAt: number | null;
  hosts: number;
}
