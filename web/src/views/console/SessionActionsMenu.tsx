import { GitBranch, GitFork, Globe, ListFilter, MessageSquarePlus } from 'lucide-react';
import { useT } from '../../i18n/store';

export function SessionActionsMenu({
  provider,
  selectedClaude,
  forkId,
  showActivity,
  onForkDetails,
  onForkConversation,
  onSideChat,
  onOpenServices,
  onToggleActivity,
}: {
  provider: 'codex' | 'agy' | 'claude-code';
  selectedClaude: boolean;
  forkId: string | null;
  showActivity: boolean;
  onForkDetails: (forkId: string) => void;
  onForkConversation: () => void;
  onSideChat: () => void;
  onOpenServices: () => void;
  onToggleActivity: () => void;
}) {
  const { t } = useT();

  return (
    <div className="session-actions__menu" id="session-actions-menu">
      {forkId ? (
        <button
          type="button"
          className="session-actions__item"
          onClick={() => onForkDetails(forkId)}
        >
          <GitBranch size={14} aria-hidden="true" />
          <span>{t('console.action.forkDetails')}</span>
        </button>
      ) : null}
      {provider === 'codex' || provider === 'agy' ? (
        <button type="button" className="session-actions__item" onClick={onForkConversation}>
          <GitFork size={14} aria-hidden="true" />
          <span>{t('console.action.forkConversation')}</span>
        </button>
      ) : null}
      <button type="button" className="session-actions__item" onClick={onSideChat}>
        <MessageSquarePlus size={14} aria-hidden="true" />
        <span>{t('console.action.sideChat')}</span>
      </button>
      {!selectedClaude ? (
        <>
          <button type="button" className="session-actions__item" onClick={onOpenServices}>
            <Globe size={14} aria-hidden="true" />
            <span>{t('console.action.webServices')}</span>
          </button>
          <button type="button" className="session-actions__item" onClick={onToggleActivity}>
            <ListFilter size={14} aria-hidden="true" />
            <span>
              {showActivity ? t('console.action.hideActivity') : t('console.action.showActivity')}
            </span>
          </button>
        </>
      ) : null}
    </div>
  );
}
