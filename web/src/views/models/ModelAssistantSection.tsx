import { Plus, Trash2 } from 'lucide-react';
import type { FormEvent } from 'react';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import { modelGatewayApi, type ModelAssistant } from './modelGatewayApi';
import type { AssistantFormState, ModelChoice } from './modelGatewayViewState';

interface ModelAssistantSectionProps {
  form: AssistantFormState;
  choices: ModelChoice[];
  assistants: ModelAssistant[];
  onFormChange: (next: AssistantFormState) => void;
  onCreate: (event: FormEvent<HTMLFormElement>) => void;
  onAction: (action: () => Promise<unknown>, successKey?: MessageKey) => Promise<void>;
}

export function ModelAssistantSection({
  form,
  choices,
  assistants,
  onFormChange,
  onCreate,
  onAction,
}: ModelAssistantSectionProps) {
  const { t } = useT();

  return (
    <section className="models-view__panel">
      <form className="mg-form" onSubmit={onCreate}>
        <div className="mg-form__grid">
          <label>
            <span>{t('models.assistant.name')}</span>
            <input
              required
              maxLength={80}
              value={form.displayName}
              onChange={(event) => onFormChange({ ...form, displayName: event.target.value })}
            />
          </label>
          <label>
            <span>{t('models.assistant.model')}</span>
            <select
              value={form.modelChoice}
              onChange={(event) => onFormChange({ ...form, modelChoice: event.target.value })}
            >
              <option value="">{t('models.assistant.noDefaultModel')}</option>
              {choices.map((choice) => (
                <option key={choice.value} value={choice.value}>
                  {choice.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>{t('models.assistant.temperature')}</span>
            <input
              type="number"
              min="0"
              max="2"
              step="0.1"
              value={form.temperature}
              onChange={(event) => onFormChange({ ...form, temperature: event.target.value })}
            />
          </label>
          <label>
            <span>{t('models.assistant.maxTokens')}</span>
            <input
              type="number"
              min="1"
              max="200000"
              value={form.maxTokens}
              onChange={(event) => onFormChange({ ...form, maxTokens: event.target.value })}
            />
          </label>
        </div>
        <label>
          <span>{t('models.assistant.systemPrompt')}</span>
          <textarea
            rows={3}
            maxLength={16000}
            value={form.systemPrompt}
            placeholder={t('models.assistant.systemPromptPlaceholder')}
            onChange={(event) => onFormChange({ ...form, systemPrompt: event.target.value })}
          />
        </label>
        <div className="mg-form__foot">
          <span className="mg-muted">{t('models.assistant.optional')}</span>
          <button type="submit" className="button button--primary">
            <Plus size={15} aria-hidden="true" />
            {t('models.create')}
          </button>
        </div>
      </form>
      <div className="mg-list">
        {assistants.length === 0 ? (
          <div className="models-view__state">{t('models.assistant.empty')}</div>
        ) : (
          assistants.map((assistant) => (
            <article className="mg-card" key={assistant.id}>
              <div className="mg-card__head">
                <strong>{assistant.displayName}</strong>
                <button
                  type="button"
                  className="button button--danger"
                  onClick={() => {
                    if (window.confirm(t('models.assistant.deleteConfirm'))) {
                      void onAction(() =>
                        modelGatewayApi.deleteAssistant(assistant.id, assistant.revision),
                      );
                    }
                  }}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  {t('models.delete')}
                </button>
              </div>
              {assistant.defaultEndpointId && assistant.defaultModelId ? (
                <code>{assistant.defaultModelId}</code>
              ) : (
                <span className="mg-muted">{t('models.assistant.noDefaultModel')}</span>
              )}
              {assistant.systemPrompt ? (
                <p className="mg-prompt">{assistant.systemPrompt}</p>
              ) : null}
            </article>
          ))
        )}
      </div>
    </section>
  );
}
