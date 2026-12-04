import { useEffect, useState } from 'react';
import { api, type AgentInfo, type User } from '../../../lib/api';
import { desktopBridge } from '../../../lib/desktop';
import type { Translator } from '../../../i18n/store';
import { messageOf } from './helpers';

export function useSettingsAccounts({
  admin,
  onSignedOut,
  setBusy,
  setError,
  t,
}: {
  admin: boolean;
  onSignedOut: () => void;
  setBusy: (busy: boolean) => void;
  setError: (error: string) => void;
  t: Translator['t'];
}) {
  const [users, setUsers] = useState<User[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(admin);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState('member');
  const [passwordFor, setPasswordFor] = useState<string | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [deleteFor, setDeleteFor] = useState<string | null>(null);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [agentName, setAgentName] = useState('Local agent');
  const [agentToken, setAgentToken] = useState<{ name: string; token: string } | null>(null);
  const [revokeAgentFor, setRevokeAgentFor] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    void api
      .agents()
      .then((result) => setAgents(result.agents))
      .catch(() => setAgents([]));
  }, []);

  useEffect(() => {
    if (!admin) return;
    let active = true;
    setLoadingUsers(true);
    void api
      .users()
      .then((result) => {
        if (active) setUsers(result.users);
      })
      .catch((cause: unknown) => {
        if (active) setError(messageOf(cause, t('settings.error.loadUsers')));
      })
      .finally(() => {
        if (active) setLoadingUsers(false);
      });
    return () => {
      active = false;
    };
  }, [admin]);

  const createAgent = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await api.createAgent(agentName.trim() || 'Local agent');
      setAgents((current) => [
        ...current,
        {
          id: result.agent.id,
          name: result.agent.name,
          online: false,
          createdAt: Date.now(),
          lastSeenAt: null,
          hosts: 0,
        },
      ]);
      setAgentToken({ name: result.agent.name, token: result.token });
      setAgentName('Local agent');
      setCopied(false);
    } catch (cause) {
      setError(messageOf(cause, t('settings.error.createAgent')));
    } finally {
      setBusy(false);
    }
  };

  const revokeAgent = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      await api.deleteAgent(id);
      setAgents((current) => current.filter((entry) => entry.id !== id));
      setRevokeAgentFor(null);
    } catch (cause) {
      setError(messageOf(cause, t('settings.error.revokeAgent')));
    } finally {
      setBusy(false);
    }
  };

  const copyToken = async () => {
    if (!agentToken) return;
    try {
      await desktopBridge.copyText(agentToken.token);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const signOut = async () => {
    setBusy(true);
    setError('');
    try {
      await api.logout();
      onSignedOut();
    } catch (cause) {
      setError(messageOf(cause, t('settings.error.signOut')));
      setBusy(false);
    }
  };

  const createUser = async () => {
    if (!username.trim() || !password) {
      setError(t('settings.security.usersRequired'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api.createUser(username.trim(), password, role);
      setUsers((current) => [...current, result.user]);
      setUsername('');
      setPassword('');
      setRole('member');
    } catch (cause) {
      setError(messageOf(cause, t('settings.error.createUser')));
    } finally {
      setBusy(false);
    }
  };

  const savePassword = async () => {
    if (!passwordFor || !newPassword) return;
    setBusy(true);
    setError('');
    try {
      await api.setUserPassword(passwordFor, newPassword);
      setPasswordFor(null);
      setNewPassword('');
    } catch (cause) {
      setError(messageOf(cause, t('settings.error.changePassword')));
    } finally {
      setBusy(false);
    }
  };

  const removeUser = async () => {
    if (!deleteFor) return;
    setBusy(true);
    setError('');
    try {
      await api.deleteUser(deleteFor);
      setUsers((current) => current.filter((item) => item.id !== deleteFor));
      setDeleteFor(null);
    } catch (cause) {
      setError(messageOf(cause, t('settings.error.deleteUser')));
    } finally {
      setBusy(false);
    }
  };

  return {
    agents,
    agentName,
    agentToken,
    copied,
    revokeAgentFor,
    users,
    loadingUsers,
    username,
    password,
    role,
    passwordFor,
    newPassword,
    deleteFor,
    createAgent,
    revokeAgent,
    copyToken,
    setAgentName,
    setRevokeAgentFor,
    createUser,
    signOut,
    setPasswordFor,
    setDeleteFor,
    setNewPassword,
    setUsername,
    setPassword,
    setRole,
    savePassword,
    removeUser,
  };
}
