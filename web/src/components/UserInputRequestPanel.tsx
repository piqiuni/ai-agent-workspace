import { useCallback, useEffect, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Circle, CircleDot, MessageCircleQuestion, Send, Square, SquareCheck, X } from 'lucide-react';
import {
  api,
  ApiError,
  type UserInputField,
  type UserInputFieldAnswer,
  type UserInputRequest,
} from '../lib/api';
import { messageOf } from '../views/console/sessionEvents';
import { useT } from '../i18n/store';
import { startVisibilityInterval } from '../lib/visibilityInterval';

const POLL_MS = 8_000;

type AnswersByRequest = Record<string, Record<string, UserInputFieldAnswer>>;

function focusComposer(): void {
  const input = document.querySelector<HTMLTextAreaElement>('.composer-input');
  input?.focus();
}

function initialAnswer(field: UserInputField): UserInputFieldAnswer {
  if (field.kind === 'confirm') {
    return { confirmed: typeof field.defaultValue === 'boolean' ? field.defaultValue : undefined };
  }
  if (field.kind === 'select') {
    return typeof field.defaultValue === 'string'
      ? { selectedIds: [field.defaultValue] }
      : {};
  }
  if (field.kind === 'multiselect') {
    return Array.isArray(field.defaultValue)
      ? { selectedIds: field.defaultValue }
      : {};
  }
  return typeof field.defaultValue === 'string' || typeof field.defaultValue === 'number'
    ? { text: String(field.defaultValue) }
    : {};
}

function initialAnswers(request: UserInputRequest): Record<string, UserInputFieldAnswer> {
  return Object.fromEntries(
    request.fields.map((field) => [field.id, initialAnswer(field)]),
  );
}

function fieldAnswer(
  answers: Record<string, UserInputFieldAnswer>,
  field: UserInputField,
): UserInputFieldAnswer {
  return answers[field.id] ?? initialAnswer(field);
}

function FieldControl({
  field,
  answer,
  disabled,
  onChange,
}: {
  field: UserInputField;
  answer: UserInputFieldAnswer;
  disabled: boolean;
  onChange: (next: UserInputFieldAnswer) => void;
}) {
  const { t } = useT();
  if (field.kind === 'confirm') {
    return (
      <div className="user-input-choice-row" role="group" aria-label={field.label}>
        <button
          type="button"
          className="button button--small"
          aria-pressed={answer.confirmed === true}
          disabled={disabled}
          onClick={() => onChange({ confirmed: true })}
        >
          {answer.confirmed === true ? <Check size={14} aria-hidden="true" /> : null}
          {t('console.userInput.confirmYes')}
        </button>
        <button
          type="button"
          className="button button--small"
          aria-pressed={answer.confirmed === false}
          disabled={disabled}
          onClick={() => onChange({ confirmed: false })}
        >
          {answer.confirmed === false ? <Check size={14} aria-hidden="true" /> : null}
          {t('console.userInput.confirmNo')}
        </button>
      </div>
    );
  }
  if (field.kind === 'select' || field.kind === 'multiselect') {
    const selected = answer.selectedIds ?? [];
    return (
      <div className="user-input-options" role="group" aria-label={field.label}>
        {(field.options ?? []).map((option) => {
          const active = selected.includes(option.id);
          const Indicator = field.kind === 'select'
            ? active ? CircleDot : Circle
            : active ? SquareCheck : Square;
          return (
            <button
              key={option.id}
              type="button"
              className={`user-input-option${active ? ' is-selected' : ''}`}
              aria-pressed={active}
              disabled={disabled}
              onClick={() => {
                if (field.kind === 'select') {
                  onChange({ selectedIds: [option.id] });
                  return;
                }
                onChange({
                  selectedIds: active
                    ? selected.filter((id) => id !== option.id)
                    : [...selected, option.id],
                });
              }}
            >
              <Indicator size={15} className="user-input-option__mark" aria-hidden="true" />
              <span className="user-input-option__label">{option.label}</span>
              {option.description ? (
                <span className="user-input-option__detail">{option.description}</span>
              ) : null}
            </button>
          );
        })}
        {field.allowOther ? (
          <input
            className="user-input-text"
            type={field.text?.secret ? 'password' : 'text'}
            value={answer.text ?? ''}
            maxLength={field.text?.maxLength ?? 8_000}
            placeholder={t('console.userInput.otherPlaceholder')}
            aria-label={`${field.label} · ${t('console.userInput.otherPlaceholder')}`}
            disabled={disabled}
            onChange={(event) =>
              onChange({ selectedIds: [], text: event.target.value })
            }
          />
        ) : null}
      </div>
    );
  }
  const text = field.text;
  if (text?.multiline) {
    return (
      <textarea
        className="user-input-text user-input-text--multiline"
        value={answer.text ?? ''}
        minLength={text.minLength}
        maxLength={text.maxLength}
        rows={3}
        placeholder={text.placeholder ?? t('console.userInput.answerPlaceholder')}
        aria-label={field.label}
        disabled={disabled}
        onChange={(event) => onChange({ text: event.target.value })}
      />
    );
  }
  return (
    <input
      className="user-input-text"
      type={text?.secret ? 'password' : text?.valueType === 'number' ? 'number' : 'text'}
      value={answer.text ?? ''}
      minLength={text?.minLength ?? 0}
      maxLength={text?.maxLength ?? 8_000}
      min={text?.minimum ?? undefined}
      max={text?.maximum ?? undefined}
      placeholder={
        text?.placeholder ??
        (text?.valueType === 'number'
          ? t('console.userInput.numberPlaceholder')
          : t('console.userInput.answerPlaceholder'))
      }
      aria-label={field.label}
      disabled={disabled}
      onChange={(event) => onChange({ text: event.target.value })}
    />
  );
}

function RequestCard({
  request,
  answers,
  busy,
  onAnswer,
  onSubmit,
  onCancel,
}: {
  request: UserInputRequest;
  answers: Record<string, UserInputFieldAnswer>;
  busy: boolean;
  onAnswer: (fieldId: string, next: UserInputFieldAnswer) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  const expired = request.expiresAt !== null && Date.now() > request.expiresAt;
  const disabled = busy || expired || !request.supported;
  return (
    <div
      className={`user-input-request${expired ? ' is-expired' : ''}`}
      data-request-id={request.requestId}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || busy || expired) return;
        if (event.key === 'Escape') {
          event.stopPropagation();
          onCancel();
        } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement && request.supported) {
          event.preventDefault();
          onSubmit();
        }
      }}
    >
      <div className="user-input-request__head">
        <span className="user-input-request__icon" aria-hidden="true">
          <MessageCircleQuestion size={15} />
        </span>
        <div className="user-input-request__heading">
          <span className="user-input-request__title">{request.title}</span>
          <span className="user-input-request__source">{request.sourceMethod}</span>
        </div>
        {busy ? <span className="user-input-request__busy">{t('console.userInput.submitting')}</span> : null}
      </div>
      {request.summary ? <p className="user-input-request__summary">{request.summary}</p> : null}
      {!request.supported ? (
        <p className="user-input-request__notice">
          {request.unsupportedReason ?? t('console.userInput.unsupported')}
        </p>
      ) : null}
      {expired ? (
        <p className="user-input-request__notice">{t('console.userInput.stale')}</p>
      ) : null}
      {request.supported ? (
        <div className="user-input-fields">
          {request.fields.map((field) => (
            <div className="user-input-field" key={field.id}>
              <span className="user-input-field__label">
                {field.label}
                {field.required ? (
                  <span className="user-input-field__required">{t('console.userInput.required')}</span>
                ) : null}
              </span>
              {field.description ? (
                <span className="user-input-field__detail">{field.description}</span>
              ) : null}
              <FieldControl
                field={field}
                answer={fieldAnswer(answers, field)}
                disabled={disabled}
                onChange={(next) => onAnswer(field.id, next)}
              />
            </div>
          ))}
        </div>
      ) : null}
      <div className="user-input-request__actions">
        {request.supported && !expired ? (
          <button
            type="button"
            className="button button--small button--accent"
            disabled={disabled}
            onClick={onSubmit}
          >
            <Send size={12} aria-hidden="true" />
            {t('console.userInput.submit')}
          </button>
        ) : null}
        {!expired ? (
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={busy}
            onClick={onCancel}
          >
            <X size={12} aria-hidden="true" />
            {t('console.userInput.cancel')}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * In-transcript input panel. It reads Hub request identities directly so the
 * Inbox and transcript can never disagree about which request is pending.
 */
export function UserInputRequestPanel({
  hostId,
  sessionId,
}: {
  hostId?: string | null;
  sessionId?: string | null;
}) {
  const { t } = useT();
  const [requests, setRequests] = useState<UserInputRequest[]>([]);
  const [answers, setAnswers] = useState<AnswersByRequest>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    if (!hostId || !sessionId) {
      setRequests([]);
      setError('');
      return;
    }
    let active = true;
    const load = async () => {
      try {
        const result = await api.userInputRequests(hostId, sessionId);
        if (!active) return;
        setRequests(result.requests);
        setAnswers((current) => {
          const next = { ...current };
          for (const request of result.requests) {
            if (!next[request.requestId]) {
              next[request.requestId] = initialAnswers(request);
            }
          }
          return next;
        });
        setError('');
      } catch (cause) {
        if (!active) return;
        if (!(cause instanceof ApiError && cause.status === 503)) {
          setRequests([]);
        }
        setError(
          cause instanceof ApiError && cause.status === 503
            ? t('console.userInput.offline')
            : messageOf(cause, t('console.userInput.loadFailed')),
        );
      }
    };
    const stop = startVisibilityInterval(() => void load(), POLL_MS, {
      pauseOnBlur: true,
      immediate: true,
    });
    return () => {
      active = false;
      stop();
    };
  }, [hostId, sessionId, t]);

  useEffect(() => {
    if (requests.length > 0) setCollapsed(false);
  }, [requests.length]);

  const removeRequest = useCallback((requestId: string) => {
    setRequests((current) => current.filter((entry) => entry.requestId !== requestId));
    focusComposer();
  }, []);

  const respond = useCallback(
    async (request: UserInputRequest, decision: 'submit' | 'cancel') => {
      if (!hostId || !sessionId || busyId) return;
      setBusyId(request.requestId);
      setError('');
      try {
        await api.respondUserInput(hostId, sessionId, {
          requestId: request.requestId,
          decision,
          answers: decision === 'submit' ? answers[request.requestId] ?? {} : {},
        });
        removeRequest(request.requestId);
        setAnswers((current) => {
          const next = { ...current };
          delete next[request.requestId];
          return next;
        });
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 404) {
          removeRequest(request.requestId);
          setError(t('console.userInput.stale'));
        } else if (
          cause instanceof ApiError &&
          (String(cause.code) === 'unsupported_cancel' ||
            String(cause.code) === 'unsupported_schema')
        ) {
          setError(t('console.userInput.cancelUnsupported'));
        } else {
          setError(
            messageOf(
              cause,
              decision === 'submit'
                ? t('console.userInput.submitFailed')
                : t('console.userInput.cancelFailed'),
            ),
          );
        }
      } finally {
        setBusyId(null);
      }
    },
    [answers, busyId, hostId, removeRequest, sessionId, t],
  );

  if (!requests.length) return null;
  return (
    <section className="user-input-panel" aria-label={t('console.userInput.title')} aria-live="polite">
      <div className="user-input-panel__head">
        <span className="user-input-panel__title">
          {t('console.userInput.title')}
          <span className="user-input-panel__count">
            {t('console.userInput.count', { count: requests.length })}
          </span>
        </span>
        <button
          type="button"
          className="button button--small button--ghost"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((value) => !value)}
        >
          {collapsed ? (
            <ChevronDown size={12} aria-hidden="true" />
          ) : (
            <ChevronUp size={12} aria-hidden="true" />
          )}
          {collapsed ? t('console.userInput.show') : t('console.userInput.hide')}
        </button>
      </div>
      {error ? <p className="user-input-panel__error">{error}</p> : null}
      {collapsed ? null : (
        <>
          {requests.map((request) => (
            <RequestCard
              key={request.requestId}
              request={request}
              answers={answers[request.requestId] ?? initialAnswers(request)}
              busy={busyId === request.requestId}
              onAnswer={(fieldId, next) =>
                setAnswers((current) => ({
                  ...current,
                  [request.requestId]: {
                    ...(current[request.requestId] ?? {}),
                    [fieldId]: next,
                  },
                }))
              }
              onSubmit={() => void respond(request, 'submit')}
              onCancel={() => void respond(request, 'cancel')}
            />
          ))}
        </>
      )}
    </section>
  );
}
