import * as React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  LogicalProject,
  OwnerFileConflict,
  PmStartWorkResult,
  TaskWorkspace,
  WorkItem,
  Workspace,
} from '../../lib/api';
import { api } from '../../lib/api';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';
import { canonicalItemRef, parseItemRef } from '../plan/workItemEdit';
import { CHAT_COLLECT_EVENT, type ChatSource } from '../plan/chatIntake';
import {
  dispatchPmChanged,
  dispatchPmOpenDetail,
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

const ChatCollectionModal = React.lazy(() =>
  import('../plan/ChatCollectionModal').then((module) => ({
    default: module.ChatCollectionModal,
  })),
);
const IssueIntakeModal = React.lazy(() =>
  import('../plan/IssueIntakeModal').then((module) => ({
    default: module.IssueIntakeModal,
  })),
);
const IssueStartWorkModal = React.lazy(() =>
  import('../plan/IssueStartWorkModal').then((module) => ({
    default: module.IssueStartWorkModal,
  })),
);
const IssueDetailPane = React.lazy(() =>
  import('../plan/IssueDetailPane').then((module) => ({
    default: module.IssueDetailPane,
  })),
);
const PromoteToGitHubDialog = React.lazy(() =>
  import('../plan/PromoteToGitHubDialog').then((module) => ({
    default: module.PromoteToGitHubDialog,
  })),
);

export interface PmConsoleLayerProps {
  userId?: string;
  logicalProjects: readonly LogicalProject[];
  workspaces: readonly Workspace[];
  onTaskWorkspaceCreated?: (workspace: TaskWorkspace) => void;
  onOpenChatSource?: (source: ChatSource) => void;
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
  onOpenChatSource,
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
  const detailGeneration = useRef(0);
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
      const generation = ++detailGeneration.current;
      void api.pmConfig(projectId).then(({ config }) => {
        if (generation !== detailGeneration.current) return;
        const tracker = config.mode === 'markdown' ? 'markdown' : `github:${config.githubRepo}`;
        const url = new URL(window.location.href);
        const identity = canonicalItemRef(projectId, detail.workItemRef, tracker);
        if (url.searchParams.get('pmItem') !== identity) {
          url.searchParams.set('pmItem', identity);
          window.history.pushState(null, '', url);
        }
      }).catch(() => {});
    },
    [logicalProjects, t, workspaces],
  );

  useEffect(() => {
    const restore = async () => {
      const request = ++detailGeneration.current;
      const value = new URL(window.location.href).searchParams.get('pmItem');
      const parsed = value ? parseItemRef(value) : null;
      if (parsed && logicalProjects.some(project => project.id === parsed.projectId)) {
        try {
          const { config } = await api.pmConfig(parsed.projectId);
          if (request !== detailGeneration.current) return;
          const tracker = config.mode === 'markdown' ? 'markdown' : `github:${config.githubRepo}`;
          if (tracker !== parsed.tracker) { setDetailState(null); setResolveError(t('pm.error.load')); return; }
          setDetailState({ projectId: parsed.projectId, workItemRef: parsed.ref });
        } catch {
          if (request === detailGeneration.current) { setDetailState(null); setResolveError(t('pm.error.load')); }
        }
      } else setDetailState(null);
    };
    restore();
    window.addEventListener('popstate', restore);
    return () => { detailGeneration.current++; window.removeEventListener('popstate', restore); };
  }, [logicalProjects, t]);

  const closeDetail = () => {
    detailGeneration.current++;
    setDetailState(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('pmItem');
    window.history.replaceState(null, '', url);
  };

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
      {chatCollection ? (
        <React.Suspense fallback={null}>
          <ChatCollectionModal userId={userId} projects={logicalProjects} {...chatCollection}
            onClose={() => setChatCollection(null)}
            onSaved={(projectId) => { dispatchPmChanged({ projectId }); }}
            onOpenTask={(projectId, item) => {
              dispatchPmOpenDetail({ projectId, workItemRef: item.ref, initialItem: item });
            }}
            onViewSource={onOpenChatSource} />
        </React.Suspense>
      ) : null}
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
        <React.Suspense fallback={null}>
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
        </React.Suspense>
      ) : null}

      {startWorkState ? (
        <React.Suspense fallback={null}>
          <IssueStartWorkModal
            key={JSON.stringify([userId, startWorkState.projectId, startWorkState.tracker, startWorkState.item.ref])}
            userId={userId}
            tracker={startWorkState.tracker}
            projectId={startWorkState.projectId}
            item={startWorkState.item}
            conflicts={startWorkState.conflicts as readonly OwnerFileConflict[] | undefined}
            onClose={() => setStartWorkState(null)}
            onStarted={(result) => {
              onTaskWorkspaceCreated?.(toTaskWorkspaceRecord(result));
              dispatchPmChanged({ projectId: startWorkState.projectId });
            }}
          />
        </React.Suspense>
      ) : null}

      {detailState ? (
        <React.Suspense fallback={null}>
          <IssueDetailPane
            userId={userId}
            key={`${detailState.projectId}:${detailState.workItemRef}`}
            projectId={detailState.projectId}
            workItemRef={detailState.workItemRef}
            initialItem={detailState.initialItem}
            onClose={closeDetail}
            onUpdated={() => {
              dispatchPmChanged({ projectId: detailState.projectId });
            }}
            onStartWork={(pid, item, tracker) => {
              closeDetail();
              dispatchPmOpenStartWork({ projectId: pid, item, tracker });
            }}
          />
        </React.Suspense>
      ) : null}

      {promoteState ? (
        <React.Suspense fallback={null}>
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
        </React.Suspense>
      ) : null}
    </>
  );
}
