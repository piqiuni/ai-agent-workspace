import {
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { Host, SessionSummary } from '../../lib/api';

type HostDialog = { host: Host | null; importOpen?: boolean } | null;
type ForkDialog =
  | { kind: 'create'; hostId: string; source: SessionSummary }
  | { kind: 'details'; forkId: string }
  | null;

export interface ConsoleDialogsController {
  hostDialog: HostDialog;
  setHostDialog: Dispatch<SetStateAction<HostDialog>>;
  forkDialog: ForkDialog;
  setForkDialog: Dispatch<SetStateAction<ForkDialog>>;
  newSessionOpen: boolean;
  setNewSessionOpen: Dispatch<SetStateAction<boolean>>;
  newSessionProjectId: string | null;
  setNewSessionProjectId: Dispatch<SetStateAction<string | null>>;
  inboxOpen: boolean;
  setInboxOpen: Dispatch<SetStateAction<boolean>>;
  tasksOpen: boolean;
  setTasksOpen: Dispatch<SetStateAction<boolean>>;
  delegationComposeOpen: boolean;
  setDelegationComposeOpen: Dispatch<SetStateAction<boolean>>;
  delegationReview: { initialId: string | null } | null;
  setDelegationReview: Dispatch<
    SetStateAction<{ initialId: string | null } | null>
  >;
  settingsOpen: boolean;
  setSettingsOpen: Dispatch<SetStateAction<boolean>>;
  projectImportOpen: boolean;
  setProjectImportOpen: Dispatch<SetStateAction<boolean>>;
  servicesOpen: boolean;
  setServicesOpen: Dispatch<SetStateAction<boolean>>;
  modalOpen: boolean;
  openNewSession: (projectId?: string | null) => void;
  openProjectImport: () => void;
}

export function useConsoleDialogs(): ConsoleDialogsController {
  const [hostDialog, setHostDialog] = useState<HostDialog>(null);
  const [forkDialog, setForkDialog] = useState<ForkDialog>(null);
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [newSessionProjectId, setNewSessionProjectId] =
    useState<string | null>(null);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [delegationComposeOpen, setDelegationComposeOpen] = useState(false);
  const [delegationReview, setDelegationReview] = useState<
    { initialId: string | null } | null
  >(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [projectImportOpen, setProjectImportOpen] = useState(false);
  const [servicesOpen, setServicesOpen] = useState(false);

  const modalOpen = Boolean(
    hostDialog ||
      forkDialog ||
      newSessionOpen ||
      inboxOpen ||
      tasksOpen ||
      delegationComposeOpen ||
      delegationReview ||
      settingsOpen ||
      projectImportOpen ||
      servicesOpen,
  );

  const openNewSession = (projectId?: string | null) => {
    setSettingsOpen(false);
    setNewSessionProjectId(projectId ?? null);
    setNewSessionOpen(true);
  };

  const openProjectImport = () => {
    setSettingsOpen(false);
    setProjectImportOpen(true);
  };

  return {
    hostDialog,
    setHostDialog,
    forkDialog,
    setForkDialog,
    newSessionOpen,
    setNewSessionOpen,
    newSessionProjectId,
    setNewSessionProjectId,
    inboxOpen,
    setInboxOpen,
    tasksOpen,
    setTasksOpen,
    delegationComposeOpen,
    setDelegationComposeOpen,
    delegationReview,
    setDelegationReview,
    settingsOpen,
    setSettingsOpen,
    projectImportOpen,
    setProjectImportOpen,
    servicesOpen,
    setServicesOpen,
    modalOpen,
    openNewSession,
    openProjectImport,
  };
}
