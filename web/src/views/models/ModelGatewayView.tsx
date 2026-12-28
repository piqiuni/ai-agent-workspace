import { KeyRound, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import { api, type RelayStationSummary } from '../../lib/api';
import { parseBtwSlashCommand } from '../../lib/inputSemantics';
import { useBtwSideChat } from '../console/useBtwSideChat';
import { ModelAssistantSection } from './ModelAssistantSection';
import { ModelChatSection } from './ModelChatSection';
import { ModelEndpointSection } from './ModelEndpointSection';
import {
  modelGatewayApi,
  modelGatewayErrorMessage,
  type AttemptState,
  type ChatSnapshot,
  type ChatSummary,
  type ModelAssistant,
  type ModelAttempt,
  type ModelEndpoint,
} from './modelGatewayApi';
import { modelErrorKey } from './modelGatewayErrors';
import {
  EMPTY_ASSISTANT_FORM,
  EMPTY_ENDPOINT_FORM,
  buildModelChoices,
  modelChoiceValue,
  parseEventData,
  type AssistantFormState,
  type EndpointFormState,
  type ModelGatewayTab,
} from './modelGatewayViewState';
import './modelGateway.css';

const EMPTY_SNAPSHOT: ChatSnapshot | null = null;

export function ModelGatewayView() {
  const { t } = useT();
  const [tab, setTab] = useState<ModelGatewayTab>('chat');
  const [loading, setLoading] = useState(true);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [noticeKey, setNoticeKey] = useState<MessageKey | null>(null);
  const [endpoints, setEndpoints] = useState<ModelEndpoint[]>([]);
  const [relayStations, setRelayStations] = useState<RelayStationSummary[]>([]);
  const [assistants, setAssistants] = useState<ModelAssistant[]>([]);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<ChatSnapshot | null>(EMPTY_SNAPSHOT);
  const [selectedModel, setSelectedModel] = useState('');
  const [selectedAssistantId, setSelectedAssistantId] = useState('');
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const streamRef = useRef<EventSource | null>(null);

  const [endpointForm, setEndpointForm] = useState<EndpointFormState>(EMPTY_ENDPOINT_FORM);
  const [credentialDrafts, setCredentialDrafts] = useState<Record<string, string>>({});
  const [assistantForm, setAssistantForm] =
    useState<AssistantFormState>(EMPTY_ASSISTANT_FORM);

  const choices = buildModelChoices(endpoints);
  const activeAttempt =
    snapshot?.attempts.find((attempt) => attempt.state === 'queued' || attempt.state === 'in_flight') ??
    null;
  const btw = useBtwSideChat({
    parentConversationId: selectedChatId ? `direct-model:${selectedChatId}` : null,
    parentTitle: snapshot?.chat.title ?? t('models.title'),
    hostId: 'direct-model',
    enabled: Boolean(tab === 'chat' && selectedChatId),
  });

  const closeStream = () => {
    streamRef.current?.close();
    streamRef.current = null;
  };

  async function refreshChat(chatId: string) {
    const next = await modelGatewayApi.getChat(chatId);
    setSnapshot(next);
    if (next.chat.assistantId) setSelectedAssistantId(next.chat.assistantId);
    return next;
  }

  async function openStream(chatId: string, attempt: ModelAttempt, resetContent: boolean) {
    closeStream();
    if (resetContent) {
      setSnapshot((current) =>
        current
          ? {
              ...current,
              messages: current.messages.map((message) =>
                message.id === attempt.assistantMessageId ? { ...message, content: '' } : message,
              ),
            }
          : current,
      );
    }
    const source = new EventSource(modelGatewayApi.streamUrl(chatId, attempt.id));
    streamRef.current = source;
    source.addEventListener('text_delta', (event) => {
      const payload = parseEventData<{ delta?: string }>(event);
      if (!payload?.delta) return;
      setSnapshot((current) =>
        current
          ? {
              ...current,
              messages: current.messages.map((message) =>
                message.id === attempt.assistantMessageId
                  ? { ...message, content: message.content + payload.delta }
                  : message,
              ),
            }
          : current,
      );
    });
    source.addEventListener('attempt_end', (event) => {
      const payload = parseEventData<{ state?: AttemptState; errorCode?: string | null }>(event);
      if (payload?.state) {
        setSnapshot((current) =>
          current
            ? {
                ...current,
                attempts: current.attempts.map((entry) =>
                  entry.id === attempt.id
                    ? {
                        ...entry,
                        state: payload.state!,
                        errorCode: payload.errorCode ?? entry.errorCode,
                      }
                    : entry,
                ),
              }
            : current,
        );
      }
      closeStream();
      void refreshChat(chatId).catch((error) => setErrorCode(modelGatewayErrorMessage(error)));
    });
    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED) {
        setErrorCode('stream_disconnected');
      }
    };
  }

  async function selectChat(chatId: string) {
    closeStream();
    setSelectedChatId(chatId);
    setErrorCode(null);
    try {
      const next = await refreshChat(chatId);
      const current = next.attempts.at(-1);
      if (current && (current.state === 'queued' || current.state === 'in_flight')) {
        await openStream(chatId, current, true);
      }
    } catch (error) {
      setErrorCode(modelGatewayErrorMessage(error));
    }
  }

  async function reloadData(preferredChatId?: string | null) {
    setLoading(true);
    setErrorCode(null);
    try {
      const [nextEndpoints, nextAssistants, nextChats, nextRelays] = await Promise.all([
        modelGatewayApi.listEndpoints(),
        modelGatewayApi.listAssistants(),
        modelGatewayApi.listChats(),
        api.listRelayStations().catch(() => ({ stations: [] })),
      ]);
      setEndpoints(nextEndpoints);
      setRelayStations(
        nextRelays.stations.filter((station) => !station.scopes || station.scopes.includes('chat')),
      );
      setAssistants(nextAssistants);
      setChats(nextChats);
      const target = preferredChatId ?? selectedChatId ?? nextChats[0]?.id ?? null;
      if (target) {
        setSelectedChatId(target);
        const next = await modelGatewayApi.getChat(target);
        setSnapshot(next);
        const current = next.attempts.at(-1);
        if (current && (current.state === 'queued' || current.state === 'in_flight')) {
          await openStream(target, current, true);
        }
      } else {
        setSelectedChatId(null);
        setSnapshot(null);
      }
    } catch (error) {
      setErrorCode(modelGatewayErrorMessage(error));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void reloadData();
    return () => closeStream();
    // The initial load intentionally runs once for the mounted domain.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleCreateEndpoint(event: FormEvent) {
    event.preventDefault();
    setErrorCode(null);
    setNoticeKey(null);
    try {
      const endpoint = await modelGatewayApi.createEndpoint({
        displayName: endpointForm.displayName,
        protocol: endpointForm.protocol,
        baseUrl: endpointForm.baseUrl,
        networkClass: endpointForm.networkClass,
        authMode: endpointForm.authMode,
        providerAccountId: endpointForm.providerAccountId || undefined,
        credential:
          endpointForm.authMode !== 'none' && !endpointForm.providerAccountId
            ? endpointForm.credential
            : undefined,
        models: [
          {
            modelId: endpointForm.modelId,
            source: 'manual',
            capabilities: { streaming: 'supported', toolCalling: 'unsupported' },
          },
        ],
      });
      setEndpointForm({
        ...endpointForm,
        displayName: '',
        baseUrl: '',
        credential: '',
        providerAccountId: '',
        modelId: '',
      });
      await reloadData(selectedChatId);
      if (endpoint.enabled) setNoticeKey('models.endpoint.created' as MessageKey);
    } catch (error) {
      setErrorCode(modelGatewayErrorMessage(error));
    }
  }

  async function endpointAction(action: () => Promise<unknown>, successKey?: MessageKey) {
    setErrorCode(null);
    setNoticeKey(null);
    try {
      await action();
      await reloadData(selectedChatId);
      if (successKey) setNoticeKey(successKey);
    } catch (error) {
      setErrorCode(modelGatewayErrorMessage(error));
    }
  }

  async function handleCreateAssistant(event: FormEvent) {
    event.preventDefault();
    const choice = choices.find((item) => item.value === assistantForm.modelChoice);
    setErrorCode(null);
    setNoticeKey(null);
    try {
      const temperature = assistantForm.temperature.trim()
        ? Number(assistantForm.temperature)
        : null;
      const maxOutputTokens = assistantForm.maxTokens.trim()
        ? Number(assistantForm.maxTokens)
        : null;
      await modelGatewayApi.createAssistant({
        displayName: assistantForm.displayName,
        defaultEndpointId: choice?.endpointId ?? null,
        defaultModelId: choice?.modelId ?? null,
        systemPrompt: assistantForm.systemPrompt,
        temperature,
        maxOutputTokens,
      });
      setAssistantForm(EMPTY_ASSISTANT_FORM);
      await reloadData(selectedChatId);
    } catch (error) {
      setErrorCode(modelGatewayErrorMessage(error));
    }
  }

  function handleAssistantSelection(value: string) {
    setSelectedAssistantId(value);
    const assistant = assistants.find((item) => item.id === value);
    if (assistant?.defaultEndpointId && assistant.defaultModelId) {
      const choice = modelChoiceValue(assistant.defaultEndpointId, assistant.defaultModelId);
      if (choices.some((item) => item.value === choice)) setSelectedModel(choice);
    }
  }

  async function handleNewChat() {
    setErrorCode(null);
    try {
      const chat = await modelGatewayApi.createChat(selectedAssistantId || null);
      await reloadData(chat.id);
      setTab('chat');
    } catch (error) {
      setErrorCode(modelGatewayErrorMessage(error));
    }
  }

  async function handleDeleteChat() {
    if (!selectedChatId || !window.confirm(t('models.chat.deleteConfirm'))) return;
    await endpointAction(async () => {
      closeStream();
      await modelGatewayApi.deleteChat(selectedChatId);
      setSelectedChatId(null);
      setSnapshot(null);
    });
  }

  async function handleSend(event: FormEvent) {
    event.preventDefault();
    if (!selectedChatId || !snapshot || !input.trim()) return;
    const btwQuestion = parseBtwSlashCommand(input);
    if (btwQuestion !== null) {
      setInput('');
      btw.trigger(btwQuestion);
      return;
    }
    if (activeAttempt) return;
    const choice = choices.find((item) => item.value === selectedModel);
    if (!choice) return;
    setSending(true);
    setErrorCode(null);
    try {
      const result = await modelGatewayApi.sendMessage(selectedChatId, {
        operationId: crypto.randomUUID(),
        content: input,
        endpointId: choice.endpointId,
        modelId: choice.modelId,
        assistantId: selectedAssistantId || null,
      });
      setSnapshot((current) =>
        current
          ? {
              ...current,
              messages: [...current.messages, result.userMessage, result.assistantMessage],
              attempts: [...current.attempts, result.attempt],
            }
          : current,
      );
      setInput('');
      await openStream(selectedChatId, result.attempt, false);
    } catch (error) {
      setErrorCode(modelGatewayErrorMessage(error));
    } finally {
      setSending(false);
    }
  }

  async function handleStop() {
    if (!selectedChatId || !activeAttempt) return;
    try {
      const attempt = await modelGatewayApi.cancelAttempt(selectedChatId, activeAttempt.id);
      setSnapshot((current) =>
        current
          ? {
              ...current,
              attempts: current.attempts.map((entry) =>
                entry.id === attempt.id ? attempt : entry,
              ),
            }
          : current,
      );
    } catch (error) {
      setErrorCode(modelGatewayErrorMessage(error));
    }
  }

  return (
    <div className="models-view">
      <header className="models-view__header">
        <div>
          <h2>{t('models.title')}</h2>
          <p>{t('models.subtitle')}</p>
        </div>
        <button
          type="button"
          className="button"
          onClick={() => void reloadData()}
          disabled={loading}
        >
          <RefreshCw size={15} aria-hidden="true" />
          {t('models.refresh')}
        </button>
      </header>
      <div className="messages-view__security models-view__notice">
        <KeyRound size={15} aria-hidden="true" />
        <span>{t('models.loopbackOnly')}</span>
      </div>
      {errorCode ? (
        <div className="models-view__error" role="alert">
          <span>
            {t(
              errorCode === 'stream_disconnected'
                ? 'models.error.generic'
                : modelErrorKey(errorCode),
            )}
          </span>
          <button
            type="button"
            className="icon-button"
            aria-label={t('models.close')}
            title={t('models.close')}
            onClick={() => setErrorCode(null)}
          >
            ×
          </button>
        </div>
      ) : null}
      {noticeKey ? (
        <div className="models-view__success" role="status">
          {t(noticeKey)}
        </div>
      ) : null}
      <nav className="models-view__tabs" aria-label={t('models.title')}>
        {(['chat', 'endpoints', 'assistants'] as const).map((id) => (
          <button
            key={id}
            type="button"
            className={`models-view__tab${tab === id ? ' is-active' : ''}`}
            aria-pressed={tab === id}
            onClick={() => setTab(id)}
          >
            {t(`models.tab.${id}` as MessageKey)}
          </button>
        ))}
      </nav>
      {loading ? <div className="models-view__state">{t('models.loading')}</div> : null}

      {!loading && tab === 'endpoints' ? (
        <ModelEndpointSection
          endpoints={endpoints}
          relayStations={relayStations}
          form={endpointForm}
          credentialDrafts={credentialDrafts}
          onFormChange={setEndpointForm}
          onCredentialChange={(endpointId, value) =>
            setCredentialDrafts((current) => ({ ...current, [endpointId]: value }))
          }
          onCreate={handleCreateEndpoint}
          onAction={endpointAction}
          onNoticeKeyChange={setNoticeKey}
        />
      ) : null}

      {!loading && tab === 'assistants' ? (
        <ModelAssistantSection
          form={assistantForm}
          choices={choices}
          assistants={assistants}
          onFormChange={setAssistantForm}
          onCreate={handleCreateAssistant}
          onAction={endpointAction}
        />
      ) : null}

      {!loading && tab === 'chat' ? (
        <ModelChatSection
          chats={chats}
          selectedChatId={selectedChatId}
          choices={choices}
          selectedModel={selectedModel}
          selectedAssistantId={selectedAssistantId}
          assistants={assistants}
          snapshot={snapshot}
          activeAttempt={activeAttempt}
          input={input}
          sending={sending}
          onNewChat={() => void handleNewChat()}
          onSelectChat={(chatId) => void selectChat(chatId)}
          onModelChange={setSelectedModel}
          onAssistantChange={handleAssistantSelection}
          onDeleteChat={() => void handleDeleteChat()}
          onSend={(event) => void handleSend(event)}
          onStop={() => void handleStop()}
          onInputChange={setInput}
          onTriggerBtw={btw.trigger}
          btwPanelSlot={btw.panel}
        />
      ) : null}
    </div>
  );
}
