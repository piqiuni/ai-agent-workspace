import { useEffect } from 'react';
import type { Host, LogicalProject, PluginWorkflowPreset, ServiceInfo, User } from '../../lib/api';
import { LazyPanel } from '../../components/LazyPanel';
import { NAVIGATE_ACTIVITY_EVENT } from '../../components/composer/AggregateMentionHelpers';
import { useT } from '../../i18n/store';
import { usePluginEcosystem } from '../../lib/pluginContributions';
import { MEETINGS_PLUGIN_ID, isPluginEnabled } from '../../lib/pluginPrefs';
import type { ConsoleDialogsController } from '../console/useConsoleDialogs';
import {
  DEFAULT_ACTIVITY_ID,
  isBuiltInActivityId,
  type ActivityId,
  type ActivityRegistration,
} from './activityRegistry';
import type { ChatSource } from '../plan/chatIntake';

export interface ActivityCanvasHostProps {
  activeActivity: ActivityId;
  activities: readonly ActivityRegistration[];
  activeRegistration: ActivityRegistration | null;
  dialogs: ConsoleDialogsController;
  user: User;
  hosts: Host[];
  logicalProjects?: LogicalProject[];
  services: ServiceInfo[];
  onSelectActivity: (id: ActivityId) => void;
  onOpenSession: (hostId: string, sessionId: string) => void;
  onOpenChatSource?: (source: ChatSource) => void;
  onOpenInbox: () => void;
  onOpenWorkerInspector: () => void;
  onOpenSettings: () => void;
  onSetHostEnabled: (host: Host, enabled: boolean) => Promise<Host>;
  onOpenHostTerminal?: (host: Host) => void;
  onOpenServiceTab: (service: ServiceInfo) => void;
}

/**
 * Resolves the active non-session full-canvas domain lazily so Orchestrate and
 * Nodes dashboards stay in independent code-split chunks.
 */
export function ActivityCanvasHost({
  activeActivity,
  activities,
  activeRegistration,
  dialogs,
  user,
  hosts,
  logicalProjects = [],
  services,
  onSelectActivity,
  onOpenSession,
  onOpenChatSource,
  onOpenInbox,
  onOpenWorkerInspector,
  onOpenSettings,
  onSetHostEnabled,
  onOpenHostTerminal,
  onOpenServiceTab,
}: ActivityCanvasHostProps) {
  const { t } = useT();
  const pluginEcosystem = usePluginEcosystem();
  const meetingsEnabled = isPluginEnabled(
    pluginEcosystem.enabledPrefs,
    MEETINGS_PLUGIN_ID,
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onNavigate = (event: Event) => {
      const target = (event as CustomEvent<{ activity?: unknown }>).detail?.activity;
      if (
        typeof target === 'string' &&
        (isBuiltInActivityId(target) ||
          (target === MEETINGS_PLUGIN_ID && meetingsEnabled))
      ) {
        onSelectActivity(target);
      }
    };
    window.addEventListener(NAVIGATE_ACTIVITY_EVENT, onNavigate);
    return () => window.removeEventListener(NAVIGATE_ACTIVITY_EVENT, onNavigate);
  }, [meetingsEnabled, onSelectActivity]);

  useEffect(() => {
    if (activeActivity === MEETINGS_PLUGIN_ID && !meetingsEnabled) {
      onSelectActivity(DEFAULT_ACTIVITY_ID);
    }
  }, [activeActivity, meetingsEnabled, onSelectActivity]);

  if (activeActivity === 'plan') {
    return (
      <LazyPanel
        cacheKey="canvas:plan"
        label={t('shell.activity.plan')}
        load={() =>
          Promise.all([
            import('../plan/PlanView'),
            typeof document !== 'undefined'
              ? import('../plan/plan-lazy.css').catch(() => undefined)
              : Promise.resolve(),
          ]).then(([module]) => ({
            default: module.PlanView,
          }))
        }
        render={(PlanView) => (
          <PlanView
            userId={user.id}
            hosts={hosts}
            logicalProjects={logicalProjects}
            onSelectActivity={onSelectActivity}
            onOpenSession={onOpenSession}
            onOpenChatSource={onOpenChatSource}
            onOpenInbox={onOpenInbox}
          />
        )}
      />
    );
  }

  if (activeActivity === 'orchestrate') {
    return (
      <LazyPanel
        cacheKey="canvas:orchestrate"
        label={t('shell.orchestrate.title')}
        load={() =>
          import('../orchestrate/OrchestrateView').then((module) => ({
            default: module.OrchestrateView,
          }))
        }
        render={(OrchestrateView) => (
          <OrchestrateView
            userId={user.id}
            hosts={hosts}
            onOpenSession={onOpenSession}
            onOpenTasks={() => dialogs.setTasksOpen(true)}
            onOpenInbox={onOpenInbox}
            onOpenDelegationCompose={(preset?: PluginWorkflowPreset) =>
              dialogs.openDelegationCompose(preset)
            }
            onOpenDelegationReview={(delegationId: string | null) =>
              dialogs.setDelegationReview({ initialId: delegationId })
            }
            onOpenWorkerInspector={onOpenWorkerInspector}
            onOpenSettings={onOpenSettings}
            onOpenPlan={() => onSelectActivity('plan')}
            onOpenChatDelegation={() => onSelectActivity('sessions')}
          />
        )}
      />
    );
  }

  if (activeActivity === 'nodes') {
    return (
      <LazyPanel
        cacheKey="canvas:nodes"
        label={t('shell.nodes.title')}
        load={() =>
          import('../nodes/NodesRemoteView').then((module) => ({
            default: module.NodesRemoteView,
          }))
        }
        render={(NodesRemoteView) => (
          <NodesRemoteView
            user={user}
            hosts={hosts}
            services={services}
            onAddHost={() => dialogs.setHostDialog({ host: null })}
            onImportSshConfig={() =>
              dialogs.setHostDialog({ host: null, importOpen: true })
            }
            onEditHost={(host: Host) => dialogs.setHostDialog({ host })}
            onSetHostEnabled={onSetHostEnabled}
            onOpenHostTerminal={onOpenHostTerminal}
            onOpenServiceTab={onOpenServiceTab}
            onOpenServices={() => dialogs.setServicesOpen(true)}
            onOpenSettings={onOpenSettings}
          />
        )}
      />
    );
  }

  if (activeActivity === 'extensions') {
    return (
      <LazyPanel
        cacheKey="canvas:extensions"
        label={t('shell.extensions.title')}
        load={() =>
          import('./ExtensionsSlotView').then((module) => ({
            default: module.ExtensionsSlotView,
          }))
        }
        render={(ExtensionsSlotView) => (
          <ExtensionsSlotView
            activities={activities}
            onSelectActivity={onSelectActivity}
            user={user}
            hosts={hosts}
            onOpenSession={onOpenSession}
            onOpenWorkerInspector={onOpenWorkerInspector}
            onOpenInbox={onOpenInbox}
            onOpenSettings={onOpenSettings}
          />
        )}
      />
    );
  }

  if (activeActivity === 'usage') {
    return (
      <LazyPanel
        cacheKey="canvas:usage"
        label={t('shell.activity.usage')}
        load={() =>
          import('../usage/UsageAnalyticsView').then((module) => ({
            default: module.UsageAnalyticsView,
          }))
        }
        render={(UsageAnalyticsView) => (
          <UsageAnalyticsView
            hosts={hosts}
            onOpenSession={onOpenSession}
            onOpenSettings={onOpenSettings}
          />
        )}
      />
    );
  }

  if (activeActivity === 'schedules') {
    return (
      <LazyPanel
        cacheKey="canvas:schedules"
        label={t('shell.activity.schedules')}
        load={() =>
          import('../schedules/SchedulesView').then((module) => ({
            default: module.SchedulesView,
          }))
        }
        render={(SchedulesView) => (
          <SchedulesView hosts={hosts} onOpenSession={onOpenSession} />
        )}
      />
    );
  }

  if (activeActivity === 'recap') {
    return (
      <LazyPanel
        cacheKey="canvas:recap"
        label={t('shell.activity.recap')}
        load={() =>
          import('../recap/RecapView').then((module) => ({
            default: module.RecapView,
          }))
        }
        render={(RecapView) => (
          <RecapView
            hosts={hosts}
            logicalProjects={logicalProjects}
            onOpenSession={onOpenSession}
          />
        )}
      />
    );
  }

  if (activeActivity === 'image-studio') {
    return (
      <LazyPanel
        cacheKey="canvas:image-studio"
        label={t('imageStudio.title')}
        load={() =>
          import('../imageStudio/ImageStudioView').then((module) => ({
            default: module.ImageStudioView,
          }))
        }
        render={(ImageStudioView) => <ImageStudioView />}
      />
    );
  }

  if (activeActivity === 'models') {
    return (
      <LazyPanel
        cacheKey="canvas:models"
        label={t('shell.activity.models')}
        load={() =>
          import('../models/ModelGatewayView').then((module) => ({
            default: module.ModelGatewayView,
          }))
        }
        render={(ModelGatewayView) => <ModelGatewayView />}
      />
    );
  }

  if (activeActivity === MEETINGS_PLUGIN_ID) {
    if (!meetingsEnabled) return null;
    return (
      <LazyPanel
        cacheKey="canvas:meetings"
        label={t('shell.activity.meetings')}
        load={() =>
          import('../meetings/MeetingsView').then((module) => ({
            default: module.MeetingsView,
          }))
        }
        render={(MeetingsView) => (
          <MeetingsView logicalProjects={logicalProjects} />
        )}
      />
    );
  }

  return activeRegistration?.render ? activeRegistration.render() : null;
}
