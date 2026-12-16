import { useEffect, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { IconButton } from '../../components/ui';
import { LazyPanel } from '../../components/LazyPanel';
import { useT } from '../../i18n/store';

export interface SessionActionsProps {
  visible: boolean;
  provider: 'codex' | 'agy' | 'claude-code';
  selectedClaude: boolean;
  selectedHostId: string | null;
  selectedSessionId: string | null;
  forkId: string | null;
  showActivity: boolean;
  onForkDetails: (forkId: string) => void;
  onForkConversation: () => void;
  onSideChat: () => void;
  onOpenServices: () => void;
  onToggleActivity: () => void;
}

export function SessionActions({
  visible,
  provider,
  selectedClaude,
  selectedHostId,
  selectedSessionId,
  forkId,
  showActivity,
  onForkDetails,
  onForkConversation,
  onSideChat,
  onOpenServices,
  onToggleActivity,
}: SessionActionsProps) {
  const { t } = useT();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setOpen(false);
  }, [selectedHostId, selectedSessionId]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        close();
        document.getElementById('session-actions-trigger')?.focus();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest('.session-actions')) close();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open]);

  if (!visible) return null;

  const run = (action: () => void) => {
    setOpen(false);
    action();
  };

  return (
    <div className="session-actions">
      <IconButton
        id="session-actions-trigger"
        icon={MoreHorizontal}
        label={t('console.action.moreSessionActions')}
        aria-expanded={open}
        aria-controls="session-actions-menu"
        onClick={() => setOpen((current) => !current)}
      />
      {open ? (
        <LazyPanel
          label={t('console.action.moreSessionActions')}
          load={() =>
            import('./SessionActionsMenu').then((module) => ({
              default: module.SessionActionsMenu,
            }))
          }
          render={(SessionActionsMenu) => (
            <SessionActionsMenu
              provider={provider}
              selectedClaude={selectedClaude}
              forkId={forkId}
              showActivity={showActivity}
              onForkDetails={(nextId: string) =>
                run(() => onForkDetails(nextId))
              }
              onForkConversation={() => run(onForkConversation)}
              onSideChat={() => run(onSideChat)}
              onOpenServices={() => run(onOpenServices)}
              onToggleActivity={() => run(onToggleActivity)}
            />
          )}
        />
      ) : null}
    </div>
  );
}
