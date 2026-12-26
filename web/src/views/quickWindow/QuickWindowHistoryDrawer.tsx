import * as React from 'react';
import { ExternalLink, LoaderCircle, Search } from 'lucide-react';
import type {
  Host,
  ProviderId,
  QuickWindowHistoryItem,
  SessionSummary,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import '../../i18n/dialogCatalogs';
import '../../i18n/quickWindowCatalogs';

const PROVIDER_LABELS: Record<ProviderId, string> = {
  codex: 'Codex',
  agy: 'AGY',
  'claude-code': 'Claude Code',
};

export interface QuickWindowHistoryDrawerProps {
  open: boolean;
  tab: 'temporary' | 'projects';
  search: string;
  loading: boolean;
  warning: string;
  ephemeralItems: QuickWindowHistoryItem[];
  projectSessions: SessionSummary[];
  projectSessionsTotal?: number;
  hosts: Host[];
  selectedIdentityKey: string | null;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
  onTabChange: (tab: 'temporary' | 'projects') => void;
  onSearchChange: (next: string) => void;
  onSelectTemporary: (item: QuickWindowHistoryItem) => void;
  onSelectProjectSession: (session: SessionSummary) => void;
  onOpenInMain: (hostId: string, sessionId: string) => void;
}

export function QuickWindowHistoryDrawer({
  open,
  tab,
  search,
  loading,
  warning,
  ephemeralItems,
  projectSessions,
  projectSessionsTotal,
  hosts,
  selectedIdentityKey,
  searchInputRef,
  onTabChange,
  onSearchChange,
  onSelectTemporary,
  onSelectProjectSession,
  onOpenInMain,
}: QuickWindowHistoryDrawerProps) {
  const { t } = useT();
  if (!open) return null;

  const hostById = new Map(hosts.map((host) => [host.id, host]));
  const query = search.trim().toLowerCase();
  const filteredEphemeral = query
    ? ephemeralItems.filter(
        (item) =>
          item.title.toLowerCase().includes(query) ||
          item.preview.toLowerCase().includes(query) ||
          item.hostName.toLowerCase().includes(query),
      )
    : ephemeralItems;

  return (
    <aside className="quick-window__drawer" data-qw-history-drawer="true">
      <div className="quick-window__drawer-top">
        <label className="quick-compose__search">
          <Search size={14} aria-hidden="true" />
          <input
            ref={searchInputRef}
            aria-label={t('dialog.quick.search')}
            placeholder={t('dialog.quick.search')}
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            autoComplete="off"
          />
          {loading ? (
            <LoaderCircle
              className="quick-compose__spinner"
              size={14}
              aria-label={t('dialog.quick.searching')}
            />
          ) : null}
        </label>

        <div className="quick-window__drawer-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'temporary'}
            className={`quick-window__drawer-tab${
              tab === 'temporary' ? ' quick-window__drawer-tab--active' : ''
            }`}
            onClick={() => onTabChange('temporary')}
          >
            {t('quickWindow.drawer.tabTemporary', { count: filteredEphemeral.length })}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'projects'}
            className={`quick-window__drawer-tab${
              tab === 'projects' ? ' quick-window__drawer-tab--active' : ''
            }`}
            onClick={() => onTabChange('projects')}
          >
            {t('quickWindow.drawer.tabProjects', { count: projectSessionsTotal ?? projectSessions.length })}
          </button>
        </div>
      </div>

      {warning ? <div className="quick-compose__notice">{warning}</div> : null}

      <section className="quick-compose__results" aria-label={t('dialog.quick.recent')}>
        {tab === 'temporary' ? (
          loading && filteredEphemeral.length === 0 ? (
            <div className="quick-window__drawer-skeleton" aria-hidden="true">
              <span className="quick-window__skeleton-bar quick-window__skeleton-bar--wide" />
              <span className="quick-window__skeleton-bar quick-window__skeleton-bar--mid" />
            </div>
          ) : filteredEphemeral.length > 0 ? (
            filteredEphemeral.map((item) => {
              const isSelected = selectedIdentityKey === item.identityKey;
              return (
                <div
                  className={`quick-compose__result-row${
                    isSelected ? ' quick-compose__result--selected' : ''
                  }`}
                  key={item.identityKey}
                >
                  <button
                    className={`quick-compose__result${
                      isSelected ? ' quick-compose__result--selected' : ''
                    }`}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => onSelectTemporary(item)}
                  >
                    <span className="quick-compose__result-main">
                      <strong>{item.title || t('dialog.quick.untitled')}</strong>
                      <span>
                        {item.hostName || hostById.get(item.hostId)?.name || item.hostId} ·{' '}
                        {PROVIDER_LABELS[item.provider]}
                      </span>
                    </span>
                    <span className="quick-window__mode-badge">
                      {t('quickWindow.mode.temporaryBadge')}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="icon-button quick-window__row-main-btn"
                    aria-label={t('quickWindow.header.openInMain')}
                    onClick={() => onOpenInMain(item.hostId, item.sessionId)}
                  >
                    <ExternalLink size={12} aria-hidden="true" />
                  </button>
                </div>
              );
            })
          ) : (
            <div className="quick-compose__empty">
              {query
                ? t('dialog.quick.noMatches')
                : t('quickWindow.drawer.emptyTemporary')}
            </div>
          )
        ) : projectSessions.length > 0 ? (
          projectSessions.map((session) => {
            const host = session.hostId ? hostById.get(session.hostId) : null;
            const provider = session.provider;
            const key = session.identityKey ?? `${session.hostId}:${session.id}`;
            const isSelected = selectedIdentityKey === session.identityKey;
            return (
              <div className="quick-compose__result-row" key={key}>
                <button
                  className={`quick-compose__result${
                    isSelected ? ' quick-compose__result--selected' : ''
                  }`}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => onSelectProjectSession(session)}
                >
                  <span className="quick-compose__result-main">
                    <strong>{session.title || t('dialog.quick.untitled')}</strong>
                    <span>
                      {host?.name ?? session.hostName ?? t('dialog.quick.unknownHost')} ·{' '}
                      {provider ? PROVIDER_LABELS[provider] : t('dialog.quick.unknownProvider')}
                    </span>
                  </span>
                  <span className={`quick-compose__status quick-compose__status--${session.status}`}>
                    {session.status}
                  </span>
                </button>
                {session.hostId ? (
                  <button
                    type="button"
                    className="icon-button quick-window__row-main-btn"
                    aria-label={t('quickWindow.header.openInMain')}
                    onClick={() => onOpenInMain(session.hostId!, session.id)}
                  >
                    <ExternalLink size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            );
          })
        ) : loading ? (
          <div className="quick-window__drawer-skeleton" aria-hidden="true">
            <span className="quick-window__skeleton-bar quick-window__skeleton-bar--wide" />
            <span className="quick-window__skeleton-bar quick-window__skeleton-bar--mid" />
          </div>
        ) : (
          <div className="quick-compose__empty">
            {query
              ? t('dialog.quick.noMatches')
              : t('quickWindow.drawer.emptyProjects')}
          </div>
        )}
      </section>
    </aside>
  );
}
