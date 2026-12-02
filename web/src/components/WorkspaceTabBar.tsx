import { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Globe,
  MessageSquare,
  Plus,
  TerminalSquare,
  X,
} from 'lucide-react';
import type { WorkspaceTabKind } from '../lib/workspaceTabs';
import { IconButton } from './ui';

export interface WorkspaceTabItem {
  id: string;
  kind: WorkspaceTabKind;
  title: string;
  running: boolean;
  approval: boolean;
  dormant: boolean;
}

const KIND_ICON = {
  agent: MessageSquare,
  terminal: TerminalSquare,
  service: Globe,
};

function KindGlyph({ kind, size = 13 }: { kind: WorkspaceTabKind; size?: number }) {
  const Glyph = KIND_ICON[kind];
  return <Glyph size={size} aria-hidden="true" />;
}

function statusLabel(item: WorkspaceTabItem): string {
  if (item.approval) return 'Approval needed';
  if (item.running) return 'Running';
  if (item.dormant) return 'Dormant';
  return 'Idle';
}

export function WorkspaceTabBar({
  items,
  activeId,
  compact,
  onSelect,
  onClose,
  onNewSession,
  onOpenTerminal,
}: {
  items: WorkspaceTabItem[];
  activeId: string | null;
  compact: boolean;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onNewSession: () => void;
  onOpenTerminal: () => void;
}) {
  const active = items.find((item) => item.id === activeId) ?? null;
  const hasTerminalTarget = items.some(
    (item) => item.kind !== 'service' && !item.dormant,
  );
  const terminalLabel = hasTerminalTarget ? 'Open terminal' : 'Open terminal (no session)';
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setMenuOpen(false);
      triggerRef.current?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest('.workspace-tabs--compact')) setMenuOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [menuOpen]);

  if (compact) {
    return (
      <nav className="workspace-tabs workspace-tabs--compact" aria-label="Workspace tabs">
        <button
          type="button"
          ref={triggerRef}
          className="workspace-tabs__trigger"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls="workspace-tab-menu"
          onClick={() => setMenuOpen((open) => !open)}
        >
          {active ? <KindGlyph kind={active.kind} /> : <MessageSquare size={13} aria-hidden="true" />}
          <span className="workspace-tabs__trigger-title">
            {active?.title ?? 'No open tab'}
          </span>
          {items.length > 0 ? (
            <span className="workspace-tabs__trigger-count">{items.length} open</span>
          ) : null}
          {menuOpen ? (
            <ChevronUp size={13} aria-hidden="true" />
          ) : (
            <ChevronDown size={13} aria-hidden="true" />
          )}
        </button>
        <IconButton icon={Plus} label="New session" onClick={onNewSession} />
        {menuOpen ? (
          <div className="workspace-tab-menu" id="workspace-tab-menu" role="menu">
            {items.length === 0 ? (
              <div className="workspace-tab-menu__empty">No open tabs</div>
            ) : (
              items.map((item) => (
                <div
                  key={item.id}
                  className={`workspace-tab-menu__row${
                    item.id === activeId ? ' is-active' : ''
                  }${item.dormant ? ' is-dormant' : ''}`}
                >
                  <button
                    type="button"
                    className="workspace-tab-menu__main"
                    role="menuitem"
                    onClick={() => {
                      onSelect(item.id);
                      setMenuOpen(false);
                      triggerRef.current?.focus();
                    }}
                  >
                    <KindGlyph kind={item.kind} size={14} />
                    <span className="workspace-tab-menu__title">{item.title}</span>
                    <span
                      className={`workspace-tab__dot${
                        item.approval
                          ? ' workspace-tab__dot--approval'
                          : item.running
                            ? ' workspace-tab__dot--running'
                            : item.dormant
                              ? ' workspace-tab__dot--dormant'
                              : ''
                      }`}
                      title={statusLabel(item)}
                      aria-label={statusLabel(item)}
                    />
                  </button>
                  <button
                    type="button"
                    className="workspace-tab-menu__close"
                    aria-label={`Close ${item.title}`}
                    title={`Close ${item.title}`}
                    onClick={() => onClose(item.id)}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>
              ))
            )}
          </div>
        ) : null}
      </nav>
    );
  }

  return (
    <nav className="workspace-tabs" aria-label="Workspace tabs">
      <div className="workspace-tabs__scroll" role="tablist">
        {items.length === 0 ? (
          <span className="workspace-tabs__empty">No open tabs</span>
        ) : (
          items.map((item) => {
            const selected = item.id === activeId;
            return (
              <div
                key={item.id}
                className={`workspace-tab${selected ? ' is-active' : ''}${
                  item.dormant ? ' is-dormant' : ''
                }`}
                data-tab-kind={item.kind}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className="workspace-tab__main"
                  title={item.title}
                  onClick={() => onSelect(item.id)}
                >
                  <KindGlyph kind={item.kind} />
                  <span className="workspace-tab__title">{item.title}</span>
                  <span
                    className={`workspace-tab__dot${
                      item.approval
                        ? ' workspace-tab__dot--approval'
                        : item.running
                          ? ' workspace-tab__dot--running'
                          : item.dormant
                            ? ' workspace-tab__dot--dormant'
                            : ''
                    }`}
                    title={statusLabel(item)}
                    aria-label={statusLabel(item)}
                    role="img"
                  />
                </button>
                <button
                  type="button"
                  className="workspace-tab__close"
                  aria-label={`Close ${item.title}`}
                  title={`Close ${item.title}`}
                  onClick={() => onClose(item.id)}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            );
          })
        )}
      </div>
      <div className="workspace-tabs__actions">
        <IconButton icon={Plus} label="New session" onClick={onNewSession} />
        <IconButton
          icon={TerminalSquare}
          label={terminalLabel}
          disabled={!hasTerminalTarget}
          onClick={onOpenTerminal}
        />
      </div>
    </nav>
  );
}
