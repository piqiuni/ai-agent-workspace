export type UserRole = 'admin' | 'user' | string;

export interface User {
  id: string;
  username: string;
  role: UserRole;
  createdAt?: number;
}

export interface MeResponse {
  user: User;
}

export interface SetupStatus {
  required: boolean;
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
