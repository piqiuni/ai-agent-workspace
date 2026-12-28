import { Bot, KeyRound, Plus, RefreshCw, Trash2, Unlink } from 'lucide-react';
import type { FormEvent } from 'react';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import type { RelayStationSummary } from '../../lib/api';
import {
  modelGatewayApi,
  type ModelAuthMode,
  type ModelEndpoint,
  type ModelNetworkClass,
  type ModelProtocol,
} from './modelGatewayApi';
import {
  networkKey,
  requiredAuthForProtocol,
  type EndpointFormState,
} from './modelGatewayViewState';

function protocolKey(protocol: ModelProtocol): MessageKey {
  if (protocol === 'openai-responses') return 'models.endpoint.protocolResponses';
  if (protocol === 'anthropic-messages') return 'models.endpoint.protocolAnthropic';
  if (protocol === 'gemini-generate-content') return 'models.endpoint.protocolGemini';
  return 'models.endpoint.protocolOpenAI';
}

function authKey(mode: ModelAuthMode): MessageKey {
  if (mode === 'anthropic-api-key') return 'models.endpoint.authAnthropicKey';
  if (mode === 'gemini-api-key') return 'models.endpoint.authGeminiKey';
  if (mode === 'bearer') return 'models.endpoint.authBearer';
  return 'models.endpoint.authNone';
}

function stationUrlForProtocol(station: RelayStationSummary, protocol: ModelProtocol): string {
  if (protocol === 'anthropic-messages') return station.claudeUrl;
  if (protocol === 'gemini-generate-content') return station.agyUrl;
  return station.codexUrl;
}

interface ModelEndpointSectionProps {
  endpoints: ModelEndpoint[];
  relayStations?: RelayStationSummary[];
  form: EndpointFormState;
  credentialDrafts: Record<string, string>;
  onFormChange: (next: EndpointFormState) => void;
  onCredentialChange: (endpointId: string, value: string) => void;
  onCreate: (event: FormEvent<HTMLFormElement>) => void;
  onAction: (action: () => Promise<unknown>, successKey?: MessageKey) => Promise<void>;
  onNoticeKeyChange: (key: MessageKey | null) => void;
}

export function ModelEndpointSection({
  endpoints,
  relayStations = [],
  form,
  credentialDrafts,
  onFormChange,
  onCredentialChange,
  onCreate,
  onAction,
  onNoticeKeyChange,
}: ModelEndpointSectionProps) {
  const { t } = useT();
  const chatStations = relayStations.filter(
    (station) => !station.scopes || station.scopes.includes('chat'),
  );
  const stationById = new Map(relayStations.map((station) => [station.id, station]));

  return (
    <section className="models-view__panel">
      <form className="mg-form" onSubmit={onCreate}>
        <div className="mg-form__title">
          <Bot size={17} aria-hidden="true" />
          <strong>{t('models.endpoint.title')}</strong>
        </div>
        <p className="mg-muted">{t('models.endpoint.description')}</p>
        <div className="mg-form__grid">
          <label>
            <span>{t('models.endpoint.credentialSource')}</span>
            <select
              value={form.providerAccountId}
              data-model-provider-account-select="true"
              onChange={(event) => {
                const accountId = event.target.value;
                if (!accountId) {
                  onFormChange({ ...form, providerAccountId: '' });
                  return;
                }
                const station = stationById.get(accountId);
                if (!station) return;
                onFormChange({
                  ...form,
                  providerAccountId: station.id,
                  displayName: form.displayName || station.name,
                  baseUrl: stationUrlForProtocol(station, form.protocol),
                  networkClass: station.networkClass ?? 'public-https',
                  authMode: requiredAuthForProtocol(form.protocol),
                  credential: '',
                  modelId:
                    form.modelId || station.defaultModel || station.discoveredModels[0] || '',
                });
              }}
            >
              <option value="">{t('models.endpoint.sourceManual')}</option>
              {chatStations.map((station) => (
                <option key={station.id} value={station.id}>
                  {station.name} ({station.maskedApiKey})
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>{t('models.endpoint.name')}</span>
            <input
              required
              maxLength={80}
              value={form.displayName}
              onChange={(event) => onFormChange({ ...form, displayName: event.target.value })}
            />
          </label>
          <label>
            <span>{t('models.endpoint.baseUrl')}</span>
            <input
              required
              type="url"
              value={form.baseUrl}
              placeholder={t('models.endpoint.baseUrlPlaceholder')}
              onChange={(event) => onFormChange({ ...form, baseUrl: event.target.value })}
            />
          </label>
          <label>
            <span>{t('models.endpoint.protocol')}</span>
            <select
              value={form.protocol}
              onChange={(event) => {
                const protocol = event.target.value as ModelProtocol;
                const required = requiredAuthForProtocol(protocol);
                const linkedStation = form.providerAccountId
                  ? stationById.get(form.providerAccountId)
                  : undefined;
                onFormChange({
                  ...form,
                  protocol,
                  ...(linkedStation
                    ? { baseUrl: stationUrlForProtocol(linkedStation, protocol) }
                    : {}),
                  authMode:
                    !form.providerAccountId &&
                    form.authMode === 'none' &&
                    form.networkClass !== 'public-https'
                      ? 'none'
                      : required,
                });
              }}
            >
              <option value="openai-compatible-chat">
                {t('models.endpoint.protocolOpenAI')}
              </option>
              <option value="openai-responses">
                {t('models.endpoint.protocolResponses')}
              </option>
              <option value="anthropic-messages">
                {t('models.endpoint.protocolAnthropic')}
              </option>
              <option value="gemini-generate-content">
                {t('models.endpoint.protocolGemini')}
              </option>
            </select>
          </label>
          <label>
            <span>{t('models.endpoint.network')}</span>
            <select
              value={form.networkClass}
              onChange={(event) => {
                const networkClass = event.target.value as ModelNetworkClass;
                onFormChange({
                  ...form,
                  networkClass,
                  authMode:
                    networkClass === 'public-https' && form.authMode === 'none'
                      ? requiredAuthForProtocol(form.protocol)
                      : form.authMode,
                });
              }}
            >
              <option value="loopback">{t('models.endpoint.networkLoopback')}</option>
              <option value="owner-private">{t('models.endpoint.networkPrivate')}</option>
              <option value="public-https">{t('models.endpoint.networkPublic')}</option>
            </select>
          </label>
          <label>
            <span>{t('models.endpoint.auth')}</span>
            <select
              value={form.authMode}
              disabled={Boolean(form.providerAccountId)}
              onChange={(event) =>
                onFormChange({
                  ...form,
                  authMode: event.target.value as ModelAuthMode,
                })
              }
            >
              <option
                value="none"
                disabled={form.networkClass === 'public-https' || Boolean(form.providerAccountId)}
              >
                {t('models.endpoint.authNone')}
              </option>
              <option value={requiredAuthForProtocol(form.protocol)}>
                {t(authKey(requiredAuthForProtocol(form.protocol)))}
              </option>
            </select>
          </label>
          <label>
            <span>{t('models.endpoint.modelId')}</span>
            <input
              required
              maxLength={160}
              value={form.modelId}
              placeholder={t('models.endpoint.modelIdPlaceholder')}
              onChange={(event) => onFormChange({ ...form, modelId: event.target.value })}
            />
          </label>
          {form.authMode !== 'none' && !form.providerAccountId ? (
            <label>
              <span>{t('models.endpoint.apiKey')}</span>
              <input
                required
                type="password"
                autoComplete="new-password"
                value={form.credential}
                placeholder={t('models.endpoint.apiKeyPlaceholder')}
                onChange={(event) => onFormChange({ ...form, credential: event.target.value })}
              />
            </label>
          ) : null}
          {form.providerAccountId ? (
            <span className="mg-muted">{t('models.endpoint.linkedFormNote')}</span>
          ) : null}
        </div>
        <div className="mg-form__foot">
          <span className="mg-muted">{t('models.endpoint.formNote')}</span>
          <button type="submit" className="button button--primary">
            <Plus size={15} aria-hidden="true" />
            {t('models.create')}
          </button>
        </div>
      </form>
      <div className="mg-list">
        {endpoints.length ? (
          endpoints.map((endpoint) => (
            <article className="mg-card" key={endpoint.id}>
              <div className="mg-card__head">
                <div>
                  <strong>{endpoint.displayName}</strong>
                  <div className="mg-muted">{endpoint.baseUrl}</div>
                </div>
                <span className={`mg-badge${endpoint.enabled ? ' is-good' : ''}`}>
                  {t(endpoint.enabled ? 'models.enabled' : 'models.disabled')}
                </span>
              </div>
              <div className="mg-tags">
                <span>{t(protocolKey(endpoint.protocol))}</span>
                <span>{t(networkKey(endpoint.networkClass))}</span>
                <span>{t(authKey(endpoint.authMode))}</span>
                {endpoint.providerAccountId ? (
                  <span className="mg-badge" data-model-linked-account={endpoint.providerAccountId}>
                    {t('models.endpoint.linkedAccount', {
                      name: stationById.get(endpoint.providerAccountId)?.name ?? endpoint.providerAccountId,
                    })}
                  </span>
                ) : (
                  <span>
                    {t(
                      endpoint.credentialConfigured
                        ? 'models.endpoint.credentialConfigured'
                        : 'models.endpoint.credentialMissing',
                    )}
                    {endpoint.credentialHint ? ` ${endpoint.credentialHint}` : ''}
                  </span>
                )}
              </div>
              <div className="mg-models">
                <strong>{t('models.endpoint.models')}</strong>
                {endpoint.models.length === 0 ? (
                  <span className="mg-muted">{t('models.endpoint.noModels')}</span>
                ) : (
                  endpoint.models.map((model) => (
                    <code key={model.modelId}>{model.modelId}</code>
                  ))
                )}
              </div>
              <div className="mg-key-row">
                {endpoint.providerAccountId ? (
                  <button
                    type="button"
                    className="button"
                    data-model-unlink-btn={endpoint.id}
                    onClick={() =>
                      void onAction(
                        () =>
                          modelGatewayApi.updateEndpoint(endpoint.id, {
                            expectedRevision: endpoint.revision,
                            providerAccountId: null,
                          }),
                        'models.endpoint.unlinked',
                      )
                    }
                  >
                    <Unlink size={14} aria-hidden="true" />
                    {t('models.endpoint.unlink')}
                  </button>
                ) : (
                  <>
                    {endpoint.authMode !== 'none' ? (
                      <>
                        <input
                          type="password"
                          value={credentialDrafts[endpoint.id] ?? ''}
                          placeholder={t('models.endpoint.rotatePlaceholder')}
                          onChange={(event) => onCredentialChange(endpoint.id, event.target.value)}
                        />
                        <button
                          type="button"
                          className="button"
                          disabled={!(credentialDrafts[endpoint.id] ?? '').trim()}
                          onClick={() =>
                            void onAction(async () => {
                              await modelGatewayApi.rotateCredential(
                                endpoint.id,
                                endpoint.credentialRevision,
                                credentialDrafts[endpoint.id] ?? '',
                              );
                              onCredentialChange(endpoint.id, '');
                            })
                          }
                        >
                          <KeyRound size={14} aria-hidden="true" />
                          {t('models.endpoint.rotate')}
                        </button>
                      </>
                    ) : null}
                    {endpoint.credentialConfigured && endpoint.credentialRevision ? (
                      <button
                        type="button"
                        className="button"
                        onClick={() =>
                          void onAction(() =>
                            modelGatewayApi.clearCredential(
                              endpoint.id,
                              endpoint.credentialRevision!,
                            ),
                          )
                        }
                      >
                        {t('models.endpoint.clearCredential')}
                      </button>
                    ) : null}
                  </>
                )}
              </div>
              <div className="mg-card__actions">
                <button
                  type="button"
                  className="button"
                  onClick={() =>
                    void onAction(() =>
                      modelGatewayApi.updateEndpoint(endpoint.id, {
                        expectedRevision: endpoint.revision,
                        enabled: !endpoint.enabled,
                      }),
                    )
                  }
                >
                  {t(endpoint.enabled ? 'models.disable' : 'models.enable')}
                </button>
                <button
                  type="button"
                  className="button"
                  disabled={!endpoint.enabled}
                  onClick={() =>
                    void onAction(async () => {
                      const result = await modelGatewayApi.discoverModels(endpoint.id);
                      onNoticeKeyChange(
                        result.discovery.source === 'manual_fallback'
                          ? 'models.endpoint.manualFallback'
                          : 'models.endpoint.discovered',
                      );
                    })
                  }
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  {t('models.endpoint.discover')}
                </button>
                <button
                  type="button"
                  className="button button--danger"
                  onClick={() => {
                    if (window.confirm(t('models.endpoint.deleteConfirm'))) {
                      void onAction(() =>
                        modelGatewayApi.deleteEndpoint(endpoint.id, endpoint.revision),
                      );
                    }
                  }}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  {t('models.delete')}
                </button>
              </div>
            </article>
          ))
        ) : (
          <div className="models-view__state">{t('models.endpoint.empty')}</div>
        )}
      </div>
    </section>
  );
}
