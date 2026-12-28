import { Check, Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { SideChatStreamMessage } from '../../lib/api';
import { Markdown } from '../../lib/markdown';
import { useT } from '../../i18n/store';

export interface BtwMessageListProps {
  messages: readonly SideChatStreamMessage[];
  emptyHint?: string;
}

export function BtwMessageList({ messages, emptyHint }: BtwMessageListProps) {
  const { t } = useT();
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, messages.at(-1)?.text.length]);

  const copyText = (id: string, text: string) => {
    if (!text) return;
    const nav = typeof navigator !== 'undefined' ? navigator : undefined;
    void nav?.clipboard?.writeText?.(text).catch(() => undefined);
    setCopiedId(id);
    window.setTimeout(() => {
      setCopiedId((current) => (current === id ? null : current));
    }, 1_600);
  };

  if (messages.length === 0) {
    return (
      <div className="btw-messages" aria-live="polite">
        <p className="btw-messages__empty">{emptyHint ?? t('dialog.btw.emptyHint')}</p>
      </div>
    );
  }

  return (
    <div className="btw-messages" aria-live="polite">
      {messages.map((msg) => (
        <article
          key={msg.id}
          className={`btw-message btw-message--${msg.role}`}
          data-btw-role={msg.role}
          data-btw-status={msg.status}
        >
          <header className="btw-message__head">
            <strong>{t(msg.role === 'user' ? 'dialog.btw.you' : 'dialog.btw.assistant')}</strong>
            {msg.status === 'streaming' ? <span>{t('dialog.btw.streaming')}</span> : null}
            {msg.status === 'interrupted' ? <span>{t('dialog.btw.interrupted')}</span> : null}
          </header>
          <div className="btw-message__body">
            {msg.role === 'assistant' ? (
              <Markdown source={msg.text || (msg.status === 'streaming' ? '…' : '')} />
            ) : (
              <p>{msg.text}</p>
            )}
          </div>
          {msg.role === 'assistant' && msg.text.trim() ? (
            <div className="btw-message__actions">
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={() => copyText(msg.id, msg.text)}
              >
                {copiedId === msg.id ? (
                  <Check size={12} aria-hidden="true" />
                ) : (
                  <Copy size={12} aria-hidden="true" />
                )}
                <span>{t(copiedId === msg.id ? 'dialog.btw.copied' : 'dialog.btw.copyAnswer')}</span>
              </button>
            </div>
          ) : null}
        </article>
      ))}
      <div ref={endRef} />
    </div>
  );
}
