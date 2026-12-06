import { useRef, useState } from 'react';
import { GitBranch } from 'lucide-react';
import { api, type GitWorktreeResponse, type Host, type Workspace } from '../lib/api';
import type { DraftSessionState } from '../lib/draftSession';
import { useT } from '../i18n/store';

export interface DraftWorktreeController {
  useWorktree: boolean;
  worktreeBranch: string;
  setUseWorktree: (next: boolean) => void;
  setWorktreeBranch: (next: string) => void;
  reset: () => void;
  clearCache: () => void;
  resolveTarget: (input: {
    host: Host;
    draft: DraftSessionState;
    matchedWorkspace: Workspace | null;
  }) => Promise<{ draft: DraftSessionState; matchedWorkspace: Workspace | null }>;
}

export function useDraftWorktree(): DraftWorktreeController {
  const [useWorktree, setUseWorktreeState] = useState(false);
  const [worktreeBranch, setWorktreeBranchState] = useState('');
  const createdRef = useRef<{
    hostId: string;
    sourceCwd: string;
    branchInput: string;
    result: GitWorktreeResponse;
  } | null>(null);

  const clearCache = () => {
    createdRef.current = null;
  };

  return {
    useWorktree,
    worktreeBranch,
    setUseWorktree: (next) => {
      setUseWorktreeState(next);
      createdRef.current = null;
    },
    setWorktreeBranch: (next) => {
      setWorktreeBranchState(next);
      createdRef.current = null;
    },
    reset: () => {
      setUseWorktreeState(false);
      setWorktreeBranchState('');
      createdRef.current = null;
    },
    clearCache,
    resolveTarget: async ({ host, draft, matchedWorkspace }) => {
      const sourceCwd = draft.cwd ?? matchedWorkspace?.cwd ?? null;
      if (!useWorktree || draft.lockWorkspace || host.kind !== 'local' || !sourceCwd) {
        return { draft, matchedWorkspace };
      }
      const trimmedBranch = worktreeBranch.trim();
      const cached = createdRef.current;
      const worktree =
        cached &&
        cached.hostId === host.id &&
        cached.sourceCwd === sourceCwd &&
        cached.branchInput === trimmedBranch
          ? cached.result
          : await api.gitCreateWorktree(host.id, {
              cwd: sourceCwd,
              branchName: trimmedBranch || undefined,
            });
      createdRef.current = {
        hostId: host.id,
        sourceCwd,
        branchInput: trimmedBranch,
        result: worktree,
      };
      return {
        draft: {
          ...draft,
          cwd: worktree.worktreePath,
          workspaceId: worktree.workspace?.id ?? null,
        },
        matchedWorkspace: worktree.workspace ?? null,
      };
    },
  };
}

export function DraftWorktreeOption({
  controller,
  visible,
  disabled,
  onToggleChange,
}: {
  controller: DraftWorktreeController;
  visible: boolean;
  disabled: boolean;
  onToggleChange?: () => void;
}) {
  const { t } = useT();
  if (!visible) return null;

  return (
    <div className="draft-worktree" data-testid="draft-worktree-section">
      <div className="draft-worktree__row">
        <label className="draft-worktree__toggle">
          <input
            type="checkbox"
            checked={controller.useWorktree}
            disabled={disabled}
            data-draft-worktree-toggle="true"
            onChange={(event) => {
              controller.setUseWorktree(event.target.checked);
              onToggleChange?.();
            }}
          />
          <GitBranch size={12} aria-hidden="true" />
          <span>{t('git.worktree.enableLabel')}</span>
        </label>
        {controller.useWorktree ? (
          <input
            type="text"
            className="draft-worktree__branch-input"
            data-draft-worktree-branch="true"
            value={controller.worktreeBranch}
            disabled={disabled}
            aria-label={t('git.worktree.branchLabel')}
            placeholder={t('git.worktree.branchPlaceholder')}
            onChange={(event) => controller.setWorktreeBranch(event.target.value)}
          />
        ) : null}
      </div>
      {controller.useWorktree ? (
        <p className="draft-worktree__hint">{t('git.worktree.hint')}</p>
      ) : null}
    </div>
  );
}
