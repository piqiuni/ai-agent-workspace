import { ChevronRight, MessageSquare, Plus, Send, Square, Trash2 } from 'lucide-react';
import type { FormEvent, ReactNode } from 'react';
import { useT } from '../../i18n/store';
import { parseBtwSlashCommand } from '../../lib/inputSemantics';
import type {
  ChatSnapshot,
  ChatSummary,
  ModelAssistant,
  ModelAttempt,
} from './modelGatewayApi';
import { attemptKey, type ModelChoice } from './modelGatewayViewState';

interface ModelChatSectionProps {
  chats: ChatSummary[];
  selectedChatId: string | null;
  choices: ModelChoice[];
  selectedModel: string;
  selectedAssistantId: string;
  assistants: ModelAssistant[];
  snapshot: ChatSnapshot | null;
  activeAttempt: ModelAttempt | null;
  input: string;
  sending: boolean;
  onNewChat: () => void;
  onSelectChat: (chatId: string) => void;
  onModelChange: (value: string) => void;
  onAssistantChange: (value: string) => void;
  onDeleteChat: () => void;
  onSend: (event: FormEvent<HTMLFormElement>) => void;
  onStop: () => void;
  onInputChange: (value: string) => void;
  onTriggerBtw?: (initialQuestion: string) => void;
  btwPanelSlot?: ReactNode;
}

export function ModelChatSection({
  chats,
  selectedChatId,
  choices,
  selectedModel,
  selectedAssistantId,
  assistants,
  snapshot,
  activeAttempt,
  input,
  sending,
  onNewChat,
  onSelectChat,
  onModelChange,
  onAssistantChange,
  onDeleteChat,
  onSend,
  onStop,
  onInputChange,
  onTriggerBtw,
  btwPanelSlot,
}: ModelChatSectionProps) {
  const { t } = useT();
  const isBtwDraft = parseBtwSlashCommand(input) !== null;

  return (
    <section className="mg-chat">
      <aside className="mg-chat__sidebar">
        <button type="button" className="button button--primary" onClick={onNewChat}>
          <Plus size={15} aria-hidden="true" />
          {t('models.chat.new')}
        </button>
        <div className="mg-chat__list">
          {chats.length === 0 ? (
            <span className="mg-muted">{t('models.chat.emptyList')}</span>
          ) : (
            chats.map((chat) => (
              <button
                key={chat.id}
                type="button"
                className={`mg-chat__item${chat.id === selectedChatId ? ' is-active' : ''}`}
                onClick={() => onSelectChat(chat.id)}
              >
                <MessageSquare size={15} aria-hidden="true" />
                <span>
                  <strong>{chat.title}</strong>
                  <small>{chat.preview}</small>
                </span>
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            ))
          )}
        </div>
      </aside>
      <div className={btwPanelSlot ? 'workbench-body--with-btw' : 'mg-chat__main'}>
        <div className={btwPanelSlot ? 'workbench-body__main mg-chat__main' : ''}>
        <div className="mg-chat__controls">
          <label>
            <span>{t('models.chat.model')}</span>
            <select value={selectedModel} onChange={(event) => onModelChange(event.target.value)}>
              <option value="">{t('models.chat.chooseModel')}</option>
              {choices.map((choice) => (
                <option key={choice.value} value={choice.value}>
                  {choice.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>{t('models.chat.assistant')}</span>
            <select
              value={selectedAssistantId}
              onChange={(event) => onAssistantChange(event.target.value)}
            >
              <option value="">{t('models.chat.noAssistant')}</option>
              {assistants.map((assistant) => (
                <option key={assistant.id} value={assistant.id}>
                  {assistant.displayName}
                </option>
              ))}
            </select>
          </label>
          <span className="mg-badge">{t('models.chat.chatOnly')}</span>
          {onTriggerBtw ? (
            <button
              type="button"
              className="composer-btw-btn"
              data-testid="models-btw-trigger"
              disabled={!selectedChatId}
              aria-label={t('composer.btw.aria')}
              title={t('composer.btw.title')}
              onClick={() => onTriggerBtw('')}
            >
              {t('composer.btw.trigger')}
            </button>
          ) : null}
          {selectedChatId ? (
            <button type="button" className="button button--danger" onClick={onDeleteChat}>
              <Trash2 size={14} aria-hidden="true" />
              {t('models.delete')}
            </button>
          ) : null}
        </div>
        {choices.length === 0 ? (
          <div className="models-view__state">{t('models.chat.noModels')}</div>
        ) : null}
        <div className="mg-chat__transcript" aria-live="polite">
          {!snapshot ? (
            <div className="models-view__state">{t('models.chat.empty')}</div>
          ) : snapshot.messages.length === 0 ? (
            <div className="models-view__state">{t('models.chat.empty')}</div>
          ) : (
            snapshot.messages.map((message) => {
              const attempt = snapshot.attempts.find(
                (entry) => entry.id === message.attemptId,
              );
              return (
                <article key={message.id} className={`mg-message mg-message--${message.role}`}>
                  <header>
                    <strong>
                      {t(
                        message.role === 'user'
                          ? 'models.chat.you'
                          : 'models.chat.assistantRole',
                      )}
                    </strong>
                    {message.role === 'assistant' && attempt ? (
                      <span
                        className={`mg-badge${
                          attempt.state === 'completed' ? ' is-good' : ''
                        }`}
                      >
                        {t(attemptKey(attempt.state, attempt.cancelRequested))}
                      </span>
                    ) : null}
                  </header>
                  <p>{message.content}</p>
                  {message.role === 'assistant' && attempt?.usage ? (
                    <small className="mg-muted">
                      {t('models.tokenUsage', {
                        input: attempt.usage.inputTokens ?? '—',
                        output: attempt.usage.outputTokens ?? '—',
                      })}
                    </small>
                  ) : null}
                </article>
              );
            })
          )}
        </div>
        <form className="mg-composer" onSubmit={onSend}>
          <textarea
            rows={3}
            maxLength={64000}
            value={input}
            placeholder={t('models.chat.placeholder')}
            disabled={!selectedChatId}
            onChange={(event) => onInputChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.key !== 'Enter' || event.shiftKey) return;
              if (onTriggerBtw && selectedChatId && parseBtwSlashCommand(input) !== null) {
                event.preventDefault();
                const q = parseBtwSlashCommand(input) ?? '';
                onInputChange('');
                onTriggerBtw(q);
              }
            }}
          />
          <div className="mg-composer__actions">
            <span className="mg-muted">
              {activeAttempt
                ? t(attemptKey(activeAttempt.state, activeAttempt.cancelRequested))
                : t('models.chat.chatOnly')}
            </span>
            {activeAttempt ? (
              <>
                {isBtwDraft && onTriggerBtw ? (
                  <button type="submit" className="button button--accent">
                    <Send size={14} aria-hidden="true" />
                    {t('composer.btw.trigger')}
                  </button>
                ) : null}
                <button type="button" className="button button--danger" onClick={onStop}>
                  <Square size={14} aria-hidden="true" />
                  {t('models.chat.stop')}
                </button>
              </>
            ) : (
              <button
                type="submit"
                className="button button--primary"
                disabled={
                  sending ||
                  !selectedChatId ||
                  !input.trim() ||
                  (!isBtwDraft && !choices.some((choice) => choice.value === selectedModel))
                }
              >
                <Send size={15} aria-hidden="true" />
                {t(sending ? 'models.chat.sending' : 'models.chat.send')}
              </button>
            )}
          </div>
        </form>
        </div>
        {btwPanelSlot}
      </div>
    </section>
  );
}
