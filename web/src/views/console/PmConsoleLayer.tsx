import * as React from 'react';
import { useCallback, useEffect, useState } from 'react';
import type {
  LogicalProject,
  OwnerFileConflict,
  PmStartWorkResult,
  TaskWorkspace,
  WorkItem,
  Workspace,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';
import { IssueDetailPane } from '../plan/IssueDetailPane';
import { IssueIntakeModal } from '../plan/IssueIntakeModal';
import { ChatCollectionModal } from '../plan/ChatCollectionModal';
import { CHAT_COLLECT_EVENT, type ChatSource } from '../plan/chatIntake';
import { IssueStartWorkModal } from '../plan/IssueStartWorkModal';
import { PromoteToGitHubDialog } from '../plan/PromoteToGitHubDialog';
import {
  dispatchPmChanged,
  dispatchPmOpenStartWork,
  resolveProjectForWorkspace,
  SOVREL_PM_OPEN_DETAIL_EVENT,
  SOVREL_PM_OPEN_INTAKE_EVENT,
  SOVREL_PM_OPEN_PROMOTE_EVENT,
  SOVREL_PM_OPEN_START_WORK_EVENT,
  type PmOpenDetailDetail,
  type PmOpenIntakeDetail,
  type PmOpenPromoteDetail,
  type PmOpenStartWorkDetail,
} from './usePmConsoleCoupling';

export interface PmConsoleLayerProps {
  userId?: string;
  logicalProjects: readonly LogicalProject[];
  workspaces: readonly Workspace[];
  onTaskWorkspaceCreated?: (workspace: TaskWorkspace) => void;
}

function toTaskWorkspaceRecord(result: PmStartWorkResult): TaskWorkspace {
  const tw = result.taskWorkspace as Partial<TaskWorkspace> &
    PmStartWorkResult['taskWorkspace'];
  const now = Date.now();
  return {
    id: tw.id,
    userId: tw.userId ?? '',
    hostId: tw.hostId,
    projectCwd: tw.projectCwd,
    title: tw.title,
    branchName: tw.branchName ?? null,
    worktreePath: tw.worktreePath ?? null,
    tags: Array.isArray(tw.tags) ? tw.tags : ['pm', result.item.ref],
    archived: tw.archived ?? false,
    pinned: tw.pinned ?? false,
    createdAt: tw.createdAt ?? now,
    updatedAt: tw.updatedAt ?? now,
    sessions: Array.isArray(tw.sessions) ? tw.sessions : [],
  };
}

export function PmConsoleLayer({
  userId,
  logicalProjects,
  workspaces,
  onTaskWorkspaceCreated,
}: PmConsoleLayerProps) {
  const { t } = useT();
  const [intakeState, setIntakeState] = useState<PmOpenIntakeDetail | null>(null);
  const [startWorkState, setStartWorkState] = useState<PmOpenStartWorkDetail | null>(null);
  const [detailState, setDetailState] = useState<{
    projectId: string;
    workItemRef: string;
    initialItem?: WorkItem | null;
  } | null>(null);
  const [promoteState, setPromoteState] = useState<PmOpenPromoteDetail | null>(null);
  const [resolveError, setResolveError] = useState('');
  const [chatCollection, setChatCollection] = useState<{ source: ChatSource; snapshot: string } | null>(null);
  useEffect(() => {
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<{ source: ChatSource; snapshot: string }>).detail;
      if (detail?.snapshot) setChatCollection(detail);
    };
    window.addEventListener(CHAT_COLLECT_EVENT, receive);
    return () => window.removeEventListener(CHAT_COLLECT_EVENT, receive);
  }, []);

  const handleOpenDetailEvent = useCallback(
    (detail: PmOpenDetailDetail) => {
      const resolved = resolveProjectForWorkspace(logicalProjects, workspaces, {
        projectId: detail.projectId,
        projectCwd: detail.projectCwd,
        hostId: detail.hostId,
      });
      const projectId = resolved?.id ?? detail.projectId ?? '';
      if (!projectId) {
        setResolveError(
          t('pm.error.noProjectResolved', { cwd: detail.projectCwd ?? detail.workItemRef }),
        );
        return;
      }
      setResolveError('');
      setDetailState({
        projectId,
        workItemRef: detail.workItemRef,
        initialItem: detail.initialItem ?? null,
      });
    },
    [logicalProjects, t, workspaces],
  );

  useEffect(() => {
    const onIntake = (event: Event) => {
      const detail = (event as CustomEvent<PmOpenIntakeDetail>).detail;
      if (detail?.projectId) setIntakeState(detail);
    };
    const onStartWork = (event: Event) => {
      const detail = (event as CustomEvent<PmOpenStartWorkDetail>).detail;
      if (detail?.projectId && detail.item) setStartWorkState(detail);
    };
    const onDetail = (event: Event) => {
      const detail = (event as CustomEvent<PmOpenDetailDetail>).detail;
      if (detail?.workItemRef) handleOpenDetailEvent(detail);
    };
    const onPromote = (event: Event) => {
      const detail = (event as CustomEvent<PmOpenPromoteDetail>).detail;
      if (detail?.projectId) setPromoteState(detail);
    };
    window.addEventListener(SOVREL_PM_OPEN_INTAKE_EVENT, onIntake);
    window.addEventListener(SOVREL_PM_OPEN_START_WORK_EVENT, onStartWork);
    window.addEventListener(SOVREL_PM_OPEN_DETAIL_EVENT, onDetail);
    window.addEventListener(SOVREL_PM_OPEN_PROMOTE_EVENT, onPromote);
    return () => {
      window.removeEventListener(SOVREL_PM_OPEN_INTAKE_EVENT, onIntake);
      window.removeEventListener(SOVREL_PM_OPEN_START_WORK_EVENT, onStartWork);
      window.removeEventListener(SOVREL_PM_OPEN_DETAIL_EVENT, onDetail);
      window.removeEventListener(SOVREL_PM_OPEN_PROMOTE_EVENT, onPromote);
    };
  }, [handleOpenDetailEvent]);

  const activeIntakeProject = intakeState
    ? logicalProjects.find((p) => p.id === intakeState.projectId) ?? null
    : null;

  return (
    <>
      {chatCollection ? <ChatCollectionModal userId={userId} projects={logicalProjects} {...chatCollection}
        onClose={() => setChatCollection(null)}
        onSaved={(projectId) => { setChatCollection(null); dispatchPmChanged({ projectId }); }} /> : null}
      {resolveError ? (
        <div
          className="plan-floating-toast plan-alert--error"
          role="alert"
          onClick={() => setResolveError('')}
        >
          {resolveError}
        </div>
      ) : null}

      {intakeState ? (
        <IssueIntakeModal
          projectId={intakeState.projectId}
          projectName={activeIntakeProject?.name}
          initialNotes={intakeState.initialNotes}
          initialDraftText={intakeState.initialDraftText}
          phases={intakeState.phases}
          onClose={() => setIntakeState(null)}
          onCreated={() => {
            const pid = intakeState.projectId;
            setIntakeState(null);
            dispatchPmChanged({ projectId: pid });
          }}
        />
      ) : null}

      {startWorkState ? (
        <IssueStartWorkModal
          projectId={startWorkState.projectId}
          item={startWorkState.item}
          conflicts={startWorkState.conflicts as readonly OwnerFileConflict[] | undefined}
          onClose={() => setStartWorkState(null)}
          onStarted={(result) => {
            onTaskWorkspaceCreated?.(toTaskWorkspaceRecord(result));
            dispatchPmChanged({ projectId: startWorkState.projectId });
          }}
        />
      ) : null}

      {detailState ? (
        <IssueDetailPane
          projectId={detailState.projectId}
          workItemRef={detailState.workItemRef}
          initialItem={detailState.initialItem}
          onClose={() => setDetailState(null)}
          onUpdated={() => {
            dispatchPmChanged({ projectId: detailState.projectId });
          }}
          onStartWork={(pid, item) => {
            setDetailState(null);
            dispatchPmOpenStartWork({ projectId: pid, item });
          }}
        />
      ) : null}

      {promoteState ? (
        <PromoteToGitHubDialog
          projectId={promoteState.projectId}
          githubRepo={promoteState.githubRepo}
          githubProjectNumber={promoteState.githubProjectNumber}
          phases={promoteState.phases}
          initialTab={promoteState.initialTab}
          onClose={() => setPromoteState(null)}
          onChanged={() => {
            dispatchPmChanged({ projectId: promoteState.projectId });
          }}
        />
      ) : null}
    </>
  );
}
