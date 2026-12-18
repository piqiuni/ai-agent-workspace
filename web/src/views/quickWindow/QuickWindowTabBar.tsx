import * as React from 'react';
import { LoaderCircle, Plus, X } from 'lucide-react';
import type { LogicalProject } from '../../lib/api';
import { useT } from '../../i18n/store';
import '../../i18n/quickWindowCatalogs';
import { QUICK_WINDOW_MAX_TABS, type QuickWindowTab } from './types';

export interface QuickWindowTabBarProps {
  tabs: readonly QuickWindowTab[];
  activeTabId: string;
  logicalProjects: readonly LogicalProject[];
  onSelectTab: (tabId: string) => void;
  onAddTab: () => void;
  onCloseTab: (tabId: string) => void;
}

function tabDisplayLabel(
  tab: QuickWindowTab,
  logicalProjects: readonly LogicalProject[],
  t: ReturnType<typeof useT>['t'],
): string {
  if (tab.session?.title?.trim()) return tab.session.title.trim();
  const draftFirstLine = tab.draft.trim().split(/\r?\n/, 1)[0];
  if (draftFirstLine) return draftFirstLine.slice(0, 24);
  if (tab.mode === 'project' && tab.project?.logicalProjectId) {
    const project = logicalProjects.find((p) => p.id === tab.project?.logicalProjectId);
    if (project?.name) return project.name;
  }
  return tab.mode === 'temporary'
    ? t('quickWindow.mode.temporaryBadge')
    : t('quickWindow.tabs.untitled');
}

export function QuickWindowTabBar({
  tabs,
  activeTabId,
  logicalProjects,
  onSelectTab,
  onAddTab,
  onCloseTab,
}: QuickWindowTabBarProps) {
  const { t } = useT();
  const canAdd = tabs.length < QUICK_WINDOW_MAX_TABS;

  return (
    <div
      className="quick-window__tabbar"
      role="tablist"
      aria-label={t('quickWindow.tabs.label')}
      data-qw-tabbar="true"
    >
      <div className="quick-window__tab-list">
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          const label = tabDisplayLabel(tab, logicalProjects, t);
          return (
            <div
              key={tab.id}
              className={`quick-window__tab${isActive ? ' quick-window__tab--active' : ''}`}
              data-qw-tab-id={tab.id}
            >
              <button
                type="button"
                role="tab"
                aria-selected={isActive}
                className="quick-window__tab-select"
                title={label}
                onClick={() => onSelectTab(tab.id)}
              >
                {tab.sending ? (
                  <LoaderCircle
                    size={11}
                    className="quick-compose__spinner"
                    aria-hidden="true"
                  />
                ) : (
                  <span
                    className={`quick-window__tab-dot${
                      tab.mode === 'project' ? ' quick-window__tab-dot--project' : ''
                    }`}
                    aria-hidden="true"
                  />
                )}
                <span className="quick-window__tab-title">{label}</span>
              </button>
              <button
                type="button"
                className="quick-window__tab-close"
                aria-label={t('quickWindow.tabs.closeTab', { title: label })}
                title={t('quickWindow.tabs.closeTab', { title: label })}
                data-qw-tab-close={tab.id}
                onClick={(event) => {
                  event.stopPropagation();
                  onCloseTab(tab.id);
                }}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>

      <button
        type="button"
        className="quick-window__tab-add"
        aria-label={t('quickWindow.tabs.newTab')}
        title={
          canAdd
            ? t('quickWindow.tabs.newTab')
            : t('quickWindow.tabs.limitReached', { count: QUICK_WINDOW_MAX_TABS })
        }
        disabled={!canAdd}
        data-qw-tab-add="true"
        onClick={onAddTab}
      >
        <Plus size={13} aria-hidden="true" />
      </button>
    </div>
  );
}
