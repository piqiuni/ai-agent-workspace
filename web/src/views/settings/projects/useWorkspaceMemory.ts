import { useState } from 'react';
import {
  api,
  ApiError,
  type MemoryApplyReceipt,
  type MemoryDiffIntent,
  type MemoryEntryStaleApplyReceipt,
  type MemoryEntryStaleIntent,
  type MemoryScopeResponse,
  type Workspace,
} from '../../../lib/api';
import { useT } from '../../../i18n/store';
import '../../../i18n/settingsCatalogs';

export interface MemoryEditState {
  content: string;
  preview: MemoryDiffIntent | null;
  receipt: MemoryApplyReceipt | null;
  confirming: boolean;
  busy: boolean;
  error: string;
}

export interface MemoryEntryStaleEditState {
  entryId: string;
  line: number;
  reason: string;
  preview: MemoryEntryStaleIntent | null;
  receipt: MemoryEntryStaleApplyReceipt | null;
  confirming: boolean;
  busy: boolean;
  error: string;
}

export interface WorkspaceMemoryController {
  memoryByWorkspace: Record<string, MemoryScopeResponse | null>;
  memoryBusyId: string | null;
  memoryEdits: Record<string, MemoryEditState>;
  memoryEntryEdits: Record<string, MemoryEntryStaleEditState>;
  loadMemory: (workspace: Workspace) => Promise<void>;
  openMemoryDraft: (workspaceId: string) => void;
  closeMemoryDraft: (workspaceId: string) => void;
  updateMemoryDraft: (workspaceId: string, content: string) => void;
  previewMemory: (workspaceId: string) => Promise<void>;
  confirmMemoryApply: (workspaceId: string, workspace: Workspace) => Promise<void>;
  setMemoryConfirming: (workspaceId: string, confirming: boolean) => void;
  openEntryStaleEditor: (workspaceId: string, entryId: string, line: number) => void;
  closeEntryStaleEditor: (workspaceId: string) => void;
  updateEntryStaleReason: (workspaceId: string, reason: string) => void;
  previewEntryStale: (workspaceId: string) => Promise<void>;
  confirmEntryStaleApply: (workspaceId: string, workspace: Workspace) => Promise<void>;
  setEntryStaleConfirming: (workspaceId: string, confirming: boolean) => void;
}

export function useWorkspaceMemory(onError: (message: string) => void): WorkspaceMemoryController {
  const { t } = useT();
  const [memoryByWorkspace, setMemoryByWorkspace] = useState<
    Record<string, MemoryScopeResponse | null>
  >({});
  const [memoryBusyId, setMemoryBusyId] = useState<string | null>(null);
  const [memoryEdits, setMemoryEdits] = useState<Record<string, MemoryEditState>>({});
  const [memoryEntryEdits, setMemoryEntryEdits] = useState<
    Record<string, MemoryEntryStaleEditState>
  >({});

  const loadMemory = async (workspace: Workspace) => {
    setMemoryBusyId(workspace.id);
    try {
      const result = await api.workspaceMemory(workspace.id);
      setMemoryByWorkspace((current) => ({ ...current, [workspace.id]: result }));
    } catch (cause) {
      setMemoryByWorkspace((current) => ({ ...current, [workspace.id]: null }));
      onError(messageOf(cause, t('settings.projects.error.memory')));
    } finally {
      setMemoryBusyId(null);
    }
  };

  const openMemoryDraft = (workspaceId: string) => {
    setMemoryEdits((current) =>
      current[workspaceId]
        ? current
        : {
            ...current,
            [workspaceId]: {
              content: '',
              preview: null,
              receipt: null,
              confirming: false,
              busy: false,
              error: '',
            },
          },
    );
  };

  const closeMemoryDraft = (workspaceId: string) => {
    setMemoryEdits((current) => {
      const next = { ...current };
      delete next[workspaceId];
      return next;
    });
  };

  const updateMemoryDraft = (workspaceId: string, content: string) => {
    setMemoryEdits((current) => {
      const edit = current[workspaceId];
      if (!edit) return current;
      return {
        ...current,
        [workspaceId]: { ...edit, content, preview: null, confirming: false, receipt: null },
      };
    });
  };

  const setMemoryConfirming = (workspaceId: string, confirming: boolean) => {
    setMemoryEdits((current) => {
      const edit = current[workspaceId];
      if (!edit) return current;
      return {
        ...current,
        [workspaceId]: { ...edit, confirming },
      };
    });
  };

  const previewMemory = async (workspaceId: string) => {
    const edit = memoryEdits[workspaceId];
    if (!edit || !edit.content.trim()) return;
    setMemoryEdits((current) => ({
      ...current,
      [workspaceId]: { ...edit, busy: true, error: '', confirming: false, receipt: null },
    }));
    try {
      const intent = await api.workspaceMemoryDiffIntent(
        workspaceId,
        'PROJECT_MEMORY.md',
        edit.content,
      );
      setMemoryEdits((current) => ({
        ...current,
        [workspaceId]: { ...edit, preview: intent, busy: false, error: '', confirming: false },
      }));
    } catch (cause) {
      setMemoryEdits((current) => ({
        ...current,
        [workspaceId]: {
          ...edit,
          busy: false,
          preview: null,
          confirming: false,
          error: messageOf(cause, t('settings.projects.error.memoryDiff')),
        },
      }));
    }
  };

  const confirmMemoryApply = async (workspaceId: string, workspace: Workspace) => {
    const edit = memoryEdits[workspaceId];
    const baselineHash = edit?.preview?.baseline.hash;
    if (!edit || !baselineHash) return;
    setMemoryEdits((current) => ({
      ...current,
      [workspaceId]: { ...edit, busy: true, error: '' },
    }));
    try {
      const receipt = await api.workspaceMemoryApply(workspaceId, {
        document: 'PROJECT_MEMORY.md',
        content: edit.content,
        baselineHash,
      });
      setMemoryEdits((current) => ({
        ...current,
        [workspaceId]: {
          ...edit,
          busy: false,
          preview: null,
          confirming: false,
          receipt,
          error: '',
        },
      }));
      await loadMemory(workspace);
    } catch (cause) {
      setMemoryEdits((current) => ({
        ...current,
        [workspaceId]: {
          ...edit,
          busy: false,
          confirming: false,
          error: messageOf(cause, t('settings.projects.error.memoryApply')),
        },
      }));
    }
  };

  const openEntryStaleEditor = (workspaceId: string, entryId: string, line: number) => {
    setMemoryEntryEdits((current) => ({
      ...current,
      [workspaceId]: {
        entryId,
        line,
        reason: '',
        preview: null,
        receipt: null,
        confirming: false,
        busy: false,
        error: '',
      },
    }));
  };

  const closeEntryStaleEditor = (workspaceId: string) => {
    setMemoryEntryEdits((current) => {
      const next = { ...current };
      delete next[workspaceId];
      return next;
    });
  };

  const updateEntryStaleReason = (workspaceId: string, reason: string) => {
    setMemoryEntryEdits((current) => {
      const edit = current[workspaceId];
      if (!edit) return current;
      return {
        ...current,
        [workspaceId]: {
          ...edit,
          reason,
          preview: null,
          receipt: null,
          confirming: false,
          error: '',
        },
      };
    });
  };

  const previewEntryStale = async (workspaceId: string) => {
    const edit = memoryEntryEdits[workspaceId];
    if (!edit) return;
    setMemoryEntryEdits((current) => ({
      ...current,
      [workspaceId]: { ...edit, busy: true, error: '', confirming: false, receipt: null },
    }));
    try {
      const intent = await api.workspaceMemoryEntryStaleIntent(workspaceId, edit.entryId, {
        reason: edit.reason.trim() || undefined,
        line: edit.line,
      });
      setMemoryEntryEdits((current) => ({
        ...current,
        [workspaceId]: { ...edit, preview: intent, busy: false, error: '', confirming: false },
      }));
    } catch (cause) {
      setMemoryEntryEdits((current) => ({
        ...current,
        [workspaceId]: {
          ...edit,
          busy: false,
          preview: null,
          confirming: false,
          error: messageOf(cause, t('settings.projects.error.memoryStaleIntent')),
        },
      }));
    }
  };

  const setEntryStaleConfirming = (workspaceId: string, confirming: boolean) => {
    setMemoryEntryEdits((current) => {
      const edit = current[workspaceId];
      if (!edit) return current;
      return {
        ...current,
        [workspaceId]: { ...edit, confirming },
      };
    });
  };

  const confirmEntryStaleApply = async (workspaceId: string, workspace: Workspace) => {
    const edit = memoryEntryEdits[workspaceId];
    const intent = edit?.preview;
    if (!edit || !intent || !edit.confirming) return;
    setMemoryEntryEdits((current) => ({
      ...current,
      [workspaceId]: { ...edit, busy: true, error: '' },
    }));
    try {
      const receipt = await api.workspaceMemoryEntryStaleApply(workspaceId, edit.entryId, {
        confirm: true,
        baselineHash: intent.baselineHash,
        intentHash: intent.intentHash,
        reason: edit.reason.trim() || undefined,
        line: edit.line,
      });
      setMemoryEntryEdits((current) => ({
        ...current,
        [workspaceId]: {
          ...edit,
          busy: false,
          preview: null,
          confirming: false,
          receipt,
          error: '',
        },
      }));
      await loadMemory(workspace);
    } catch (cause) {
      setMemoryEntryEdits((current) => ({
        ...current,
        [workspaceId]: {
          ...edit,
          busy: false,
          confirming: false,
          error: messageOf(cause, t('settings.projects.error.memoryStaleApply')),
        },
      }));
    }
  };

  return {
    memoryByWorkspace,
    memoryBusyId,
    memoryEdits,
    memoryEntryEdits,
    loadMemory,
    openMemoryDraft,
    closeMemoryDraft,
    updateMemoryDraft,
    previewMemory,
    confirmMemoryApply,
    setMemoryConfirming,
    openEntryStaleEditor,
    closeEntryStaleEditor,
    updateEntryStaleReason,
    previewEntryStale,
    confirmEntryStaleApply,
    setEntryStaleConfirming,
  };
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
