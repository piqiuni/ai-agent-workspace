import {
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { Host, PluginWorkflowPreset, SessionSummary } from '../../lib/api';
import type { SettingsGroupId } from '../settings/groups';

export interface SettingsTargetRequest {
  group?: SettingsGroupId;
  section?: string;
  revision: number;
}

type HostDialog = { host: Host | null; importOpen?: boolean } | null;
type ForkDialog =
  | {
      kind: 'create';
      hostId: string;
      source: SessionSummary;
      contextOnly?: boolean;
    }
  | { kind: 'details'; forkId: string }
  | null;
type SideChatDialog = {
  hostId: string;
  source: SessionSummary;
} | null;

export interface NewSessionSeed {
  hostId?: string | null;
  projectId?: string | null;
  cwd?: string | null;
}

export interface ConsoleDialogsController {
  hostDialog: HostDialog;
  setHostDialog: Dispatch<SetStateAction<HostDialog>>;
  forkDialog: ForkDialog;
  setForkDialog: Dispatch<SetStateAction<ForkDialog>>;
  sideChatDialog: SideChatDialog;
  setSideChatDialog: Dispatch<SetStateAction<SideChatDialog>>;
  newSessionOpen: boolean;
  setNewSessionOpen: Dispatch<SetStateAction<boolean>>;
  newSessionProjectId: string | null;
  setNewSessionProjectId: Dispatch<SetStateAction<string | null>>;
  newSessionHostId: string | null;
  setNewSessionHostId: Dispatch<SetStateAction<string | null>>;
  newSessionCwd: string | null;
  setNewSessionCwd: Dispatch<SetStateAction<string | null>>;
  inboxOpen: boolean;
  setInboxOpen: Dispatch<SetStateAction<boolean>>;
  tasksOpen: boolean;
  setTasksOpen: Dispatch<SetStateAction<boolean>>;
  delegationComposeOpen: boolean;
  setDelegationComposeOpen: Dispatch<SetStateAction<boolean>>;
  delegationComposePreset: PluginWorkflowPreset | null;
  setDelegationComposePreset: Dispatch<SetStateAction<PluginWorkflowPreset | null>>;
  openDelegationCompose: (preset?: PluginWorkflowPreset | null) => void;
  delegationReview: { initialId: string | null } | null;
  setDelegationReview: Dispatch<
    SetStateAction<{ initialId: string | null } | null>
  >;
  settingsOpen: boolean;
  setSettingsOpen: Dispatch<SetStateAction<boolean>>;
  settingsTarget: SettingsTargetRequest | null;
  openSettings: (group?: SettingsGroupId, section?: string) => void;
  projectImportOpen: boolean;
  setProjectImportOpen: Dispatch<SetStateAction<boolean>>;
  servicesOpen: boolean;
  setServicesOpen: Dispatch<SetStateAction<boolean>>;
  modalOpen: boolean;
  openNewSession: (projectId?: string | null, seed?: NewSessionSeed) => void;
  openProjectImport: () => void;
  openForkDialog: (seed: {
    hostId: string | null;
    source: SessionSummary | null;
    provider: SessionSummary['provider'];
    nativeId?: string | null;
    contextOnly?: boolean;
  }) => void;
  openSideChat: (seed: {
    hostId: string | null;
    source: SessionSummary | null;
    provider: SessionSummary['provider'];
    nativeId?: string | null;
  }) => void;
}

export function useConsoleDialogs(): ConsoleDialogsController {
  const [hostDialog, setHostDialog] = useState<HostDialog>(null);
  const [forkDialog, setForkDialog] = useState<ForkDialog>(null);
  const [sideChatDialog, setSideChatDialog] = useState<SideChatDialog>(null);
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [newSessionProjectId, setNewSessionProjectId] =
    useState<string | null>(null);
  const [newSessionHostId, setNewSessionHostId] = useState<string | null>(null);
  const [newSessionCwd, setNewSessionCwd] = useState<string | null>(null);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [delegationComposeOpen, setDelegationComposeOpen] = useState(false);
  const [delegationComposePreset, setDelegationComposePreset] =
    useState<PluginWorkflowPreset | null>(null);
  const [delegationReview, setDelegationReview] = useState<
    { initialId: string | null } | null
  >(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTarget, setSettingsTarget] = useState<SettingsTargetRequest | null>(null);
  const [projectImportOpen, setProjectImportOpen] = useState(false);
  const [servicesOpen, setServicesOpen] = useState(false);

  const modalOpen = Boolean(
    hostDialog ||
      forkDialog ||
      sideChatDialog ||
      newSessionOpen ||
      inboxOpen ||
      tasksOpen ||
      delegationComposeOpen ||
      delegationReview ||
      settingsOpen ||
      projectImportOpen ||
      servicesOpen,
  );

  const openNewSession = (projectId?: string | null, seed?: NewSessionSeed) => {
    setSettingsOpen(false);
    setNewSessionProjectId(seed?.projectId ?? projectId ?? null);
    setNewSessionHostId(seed?.hostId ?? null);
    setNewSessionCwd(seed?.cwd ?? null);
    setNewSessionOpen(true);
  };

  const openSettings = (group?: SettingsGroupId, section?: string) => {
    setSettingsTarget((current) => ({
      group,
      section,
      revision: (current?.revision ?? 0) + 1,
    }));
    setSettingsOpen(true);
  };

  const openProjectImport = () => {
    setSettingsOpen(false);
    setProjectImportOpen(true);
  };

  const openDelegationCompose = (preset?: PluginWorkflowPreset | null) => {
    setDelegationComposePreset(preset ?? null);
    setDelegationComposeOpen(true);
  };

  const openForkDialog = (seed: {
    hostId: string | null;
    source: SessionSummary | null;
    provider: SessionSummary['provider'];
    nativeId?: string | null;
    contextOnly?: boolean;
  }) => {
    if (!seed.hostId || !seed.source) return;
    setForkDialog({
      kind: 'create',
      hostId: seed.hostId,
      contextOnly: seed.contextOnly === true,
      source: {
        ...seed.source,
        provider: seed.provider,
        hostId: seed.hostId,
        nativeId: seed.nativeId ?? seed.source.nativeId,
      },
    });
  };

  const openSideChat = (seed: {
    hostId: string | null;
    source: SessionSummary | null;
    provider: SessionSummary['provider'];
    nativeId?: string | null;
  }) => {
    if (!seed.hostId || !seed.source) return;
    setSideChatDialog({
      hostId: seed.hostId,
      source: {
        ...seed.source,
        provider: seed.provider,
        hostId: seed.hostId,
        nativeId: seed.nativeId ?? seed.source.nativeId,
      },
    });
  };

  return {
    hostDialog,
    setHostDialog,
    forkDialog,
    setForkDialog,
    sideChatDialog,
    setSideChatDialog,
    newSessionOpen,
    setNewSessionOpen,
    newSessionProjectId,
    setNewSessionProjectId,
    newSessionHostId,
    setNewSessionHostId,
    newSessionCwd,
    setNewSessionCwd,
    inboxOpen,
    setInboxOpen,
    tasksOpen,
    setTasksOpen,
    delegationComposeOpen,
    setDelegationComposeOpen,
    delegationComposePreset,
    setDelegationComposePreset,
    openDelegationCompose,
    delegationReview,
    setDelegationReview,
    settingsOpen,
    setSettingsOpen,
    settingsTarget,
    openSettings,
    projectImportOpen,
    setProjectImportOpen,
    servicesOpen,
    setServicesOpen,
    modalOpen,
    openNewSession,
    openProjectImport,
    openForkDialog,
    openSideChat,
  };
}
