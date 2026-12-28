import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import { Search, ShieldCheck, Sparkles, Trash2, X } from 'lucide-react';
import { ProviderAccountPicker } from '../../components/ProviderAccountPicker';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import './registerCatalogs';
import {
  api,
  ApiError,
  type ImageStudioDiscoveredModel,
  type ImageStudioProtocolRecommendation,
  type ImageStudioProtocolTestResponse,
  type ImageStudioProviderId,
  type ImageStudioSafeModelEndpoint,
  type ImageStudioSettingsPublic,
  type RelayStationSummary,
} from '../../lib/api';
import {
  adaptImageStudioBaseUrl,
  ImageStudioProtocolTestBox,
  recommendImageStudioProtocolClient,
} from './ImageStudioProtocolTestBox';

export interface ImageStudioSettingsDrawerProps {
  open: boolean;
  settings: ImageStudioSettingsPublic | null;
  modelEndpoints?: readonly ImageStudioSafeModelEndpoint[];
  providerAccounts?: readonly RelayStationSummary[];
  autoLoadAccounts?: boolean;
  onClose: () => void;
  onSaved: (next: ImageStudioSettingsPublic) => void;
}

function errorText(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function protocolShort(
  t: ReturnType<typeof useT>['t'],
  protocol: ImageStudioProviderId,
): string {
  if (protocol === 'gemini-imagen') return t('imageStudio.provider.geminiImagenShort');
  if (protocol === 'gemini-generate') return t('imageStudio.provider.geminiGenerateShort');
  return t('imageStudio.provider.openaiCompatibleShort');
}

function parseStructuredTestError(
  cause: unknown,
  protocol: ImageStudioProviderId,
  model: string,
  fallback: string,
): ImageStudioProtocolTestResponse {
  if (cause instanceof ApiError && cause.payload && typeof cause.payload.errorCode === 'string') {
    return cause.payload as unknown as ImageStudioProtocolTestResponse;
  }
  return {
    ok: false,
    protocol,
    model,
    testedAt: Date.now(),
    latencyMs: 0,
    httpStatus: cause instanceof ApiError ? cause.status : null,
    errorCode: 'upstream_error',
    message: errorText(cause, fallback),
    suggestedProtocol: null,
    detail: null,
  };
}

export function ImageStudioSettingsDrawer({
  open,
  settings,
  modelEndpoints = [],
  providerAccounts,
  autoLoadAccounts = true,
  onClose,
  onSaved,
}: ImageStudioSettingsDrawerProps) {
  const { t } = useT();
  const initialActive = settings?.activeProvider ?? 'openai-compatible';
  const initialCfg = settings?.providers[initialActive];
  const initialAccountId = initialCfg?.providerAccountId ?? null;
  const initialAccount =
    initialAccountId && providerAccounts
      ? providerAccounts.find((a) => a.id === initialAccountId) ?? null
      : null;

  const [provider, setProvider] = useState<ImageStudioProviderId>(initialActive);
  const [apiBaseUrl, setApiBaseUrl] = useState(
    initialAccount
      ? adaptImageStudioBaseUrl(initialAccount.baseUrl, initialActive)
      : initialCfg?.apiBaseUrl ?? '',
  );
  const [model, setModel] = useState(initialCfg?.model ?? '');
  const [providerAccountId, setProviderAccountId] = useState<string | null>(initialAccountId);
  const [selectedAccount, setSelectedAccount] = useState<RelayStationSummary | null>(initialAccount);
  const [modelEndpointId, setModelEndpointId] = useState(initialCfg?.modelEndpointId ?? '');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);

  const [discovering, setDiscovering] = useState(false);
  const [discoveredModels, setDiscoveredModels] = useState<ImageStudioDiscoveredModel[]>([]);
  const [discoverSource, setDiscoverSource] = useState<'gemini' | 'openai' | 'cache' | 'none' | null>(null);
  const [discoverFromCache, setDiscoverFromCache] = useState(false);
  const [discoverError, setDiscoverError] = useState('');
  const [recommendation, setRecommendation] = useState<ImageStudioProtocolRecommendation | null>(null);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ImageStudioProtocolTestResponse | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  const resetProbeState = () => {
    setDiscoverError('');
    setTestResult(null);
  };

  useEffect(() => {
    if (!open || !settings) return;
    const active = settings.activeProvider;
    const cfg = settings.providers[active];
    setProvider(active);
    setApiBaseUrl(cfg.apiBaseUrl);
    setModel(cfg.model);
    setProviderAccountId(cfg.providerAccountId ?? null);
    setSelectedAccount(
      cfg.providerAccountId && providerAccounts
        ? providerAccounts.find((a) => a.id === cfg.providerAccountId) ?? null
        : null,
    );
    setModelEndpointId(cfg.modelEndpointId ?? '');
    setApiKeyInput('');
    setClearApiKey(false);
    setDiscoveredModels([]);
    setDiscoverSource(null);
    setDiscoverFromCache(false);
    setRecommendation(null);
    setDiscoverError('');
    setTestResult(null);
    setNotice('');
    setError('');
  }, [open, settings, providerAccounts]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    closeButtonRef.current?.focus();
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open || !settings) return null;

  const currentCfg = settings.providers[provider];
  const imageModels = discoveredModels.filter((m) => m.isImageModel);
  const otherModels = discoveredModels.filter((m) => !m.isImageModel);
  const selectedModelInList = discoveredModels.some((m) => m.id === model);

  const applyProtocol = (nextProtocol: ImageStudioProviderId, updateBase = true) => {
    setProvider(nextProtocol);
    if (selectedAccount) {
      setApiBaseUrl(adaptImageStudioBaseUrl(selectedAccount.baseUrl, nextProtocol));
    } else if (updateBase && apiBaseUrl.trim()) {
      setApiBaseUrl(adaptImageStudioBaseUrl(apiBaseUrl, nextProtocol));
    }
    setTestResult(null);
    setNotice('');
    setError('');
  };

  const handleAccountSelect = (accountId: string | null, account: RelayStationSummary | null) => {
    setProviderAccountId(accountId);
    setSelectedAccount(account);
    if (accountId && account) {
      setModelEndpointId('');
      setApiKeyInput('');
      setClearApiKey(false);
      setApiBaseUrl(adaptImageStudioBaseUrl(account.baseUrl, provider));
    } else if (!accountId) {
      setApiBaseUrl(currentCfg.apiBaseUrl);
    }
    resetProbeState();
    setNotice('');
    setError('');
  };

  const handleModelChange = (nextModel: string) => {
    setModel(nextModel);
    if (discoveredModels.length > 0) {
      setRecommendation(recommendImageStudioProtocolClient(discoveredModels, nextModel));
    }
    setTestResult(null);
  };

  const handleDiscover = async () => {
    setDiscovering(true);
    setDiscoverError('');
    setError('');
    try {
      const res = await api.discoverImageStudioModels({
        provider,
        providerAccountId: providerAccountId || undefined,
        modelEndpointId: !providerAccountId && modelEndpointId ? modelEndpointId : undefined,
        apiBaseUrl: !providerAccountId && !modelEndpointId ? apiBaseUrl.trim() || undefined : undefined,
        apiKey: !providerAccountId && !modelEndpointId ? apiKeyInput.trim() || undefined : undefined,
        model: model.trim() || undefined,
      });
      setDiscoveredModels(res.models);
      setDiscoverSource(res.source);
      setDiscoverFromCache(res.fromCache);
      setRecommendation(res.recommendation);
      if (!res.ok && res.error) {
        setDiscoverError(res.error);
      }
      if (res.models.length > 0 && !model.trim()) {
        const preferred = res.imageModels[0] ?? res.models[0]!.id;
        setModel(preferred);
        setRecommendation(recommendImageStudioProtocolClient(res.models, preferred));
      }
    } catch (cause) {
      setDiscoverError(errorText(cause, t('imageStudio.settings.errorLoad')));
    } finally {
      setDiscovering(false);
    }
  };

  const handleTestProtocol = async () => {
    setTesting(true);
    setTestResult(null);
    setError('');
    try {
      const res = await api.testImageStudioProtocol({
        provider,
        providerAccountId: providerAccountId || undefined,
        modelEndpointId: !providerAccountId && modelEndpointId ? modelEndpointId : undefined,
        apiBaseUrl: !providerAccountId && !modelEndpointId ? apiBaseUrl.trim() || undefined : undefined,
        apiKey: !providerAccountId && !modelEndpointId ? apiKeyInput.trim() || undefined : undefined,
        model: model.trim() || undefined,
      });
      setTestResult(res);
    } catch (cause) {
      setTestResult(parseStructuredTestError(cause, provider, model.trim(), t('imageStudio.error.generate')));
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setNotice('');
    setError('');
    try {
      const effectiveAccountId = providerAccountId?.trim() || null;
      const effectiveEndpointId = effectiveAccountId ? null : modelEndpointId.trim() || null;
      const res = await api.updateImageStudioSettings({
        activeProvider: provider,
        provider,
        apiBaseUrl: apiBaseUrl.trim(),
        model: model.trim(),
        providerAccountId: effectiveAccountId,
        modelEndpointId: effectiveEndpointId,
        apiKey: effectiveAccountId ? undefined : apiKeyInput.trim() || undefined,
        clearApiKey: effectiveAccountId ? undefined : clearApiKey || undefined,
      });
      setApiKeyInput('');
      setClearApiKey(false);
      setNotice(t('imageStudio.settings.saved'));
      onSaved(res.settings);
    } catch (cause) {
      setError(errorText(cause, t('imageStudio.settings.errorSave')));
    } finally {
      setSaving(false);
    }
  };

  const keyPlaceholder =
    currentCfg.apiKeyConfigured && !clearApiKey
      ? currentCfg.apiKeyHint
        ? t('imageStudio.settings.apiKeyConfigured', { hint: currentCfg.apiKeyHint })
        : t('imageStudio.settings.apiKeyConfiguredSimple')
      : t('imageStudio.settings.apiKeyEmpty');

  const confidenceBadge = recommendation
    ? recommendation.confidence === 'high'
      ? { cls: 'image-studio-confidence image-studio-confidence--high', text: t('imageStudio.settings.confidenceHigh') }
      : recommendation.confidence === 'medium'
        ? { cls: 'image-studio-confidence image-studio-confidence--medium', text: t('imageStudio.settings.confidenceMedium') }
        : { cls: 'image-studio-confidence', text: t('imageStudio.settings.confidenceLow') }
    : null;

  return (
    <div
      className="image-studio-drawer-layer"
      role="dialog"
      aria-modal="true"
      aria-label={t('imageStudio.settings.title')}
    >
      <button
        type="button"
        className="image-studio-drawer-backdrop"
        aria-label={t('imageStudio.settings.close')}
        onClick={onClose}
      />
      <aside className="image-studio-drawer">
        <header className="image-studio-drawer-head">
          <h3>{t('imageStudio.settings.title')}</h3>
          <button
            ref={closeButtonRef}
            type="button"
            className="icon-button"
            aria-label={t('imageStudio.settings.close')}
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <form className="image-studio-drawer-body" onSubmit={(e) => void handleSave(e)}>
          <p className="image-studio-security-note" role="note">
            <ShieldCheck size={14} aria-hidden="true" />
            <span>{t('imageStudio.settings.securityNote')}</span>
          </p>
          <p className="image-studio-security-note" role="note" data-image-studio-credential-guide="true">
            <span>{t('imageStudio.settings.credentialGuide')}</span>
          </p>

          <section className="image-studio-step" data-image-studio-step="1">
            <header className="image-studio-step__head">
              <span className="image-studio-step__num">1</span>
              <h4 className="image-studio-step__title">{t('imageStudio.settings.step1Title')}</h4>
            </header>

            <ProviderAccountPicker
              value={providerAccountId}
              onChange={handleAccountSelect}
              requiredScope="image"
              accounts={providerAccounts}
              autoLoad={autoLoadAccounts}
            />

            {providerAccountId ? (
              <div className="image-studio-linked-preview" data-image-studio-linked-account="true">
                <strong>{selectedAccount?.name ?? t('imageStudio.settings.linkedAccountTitle')}</strong>
                <span>{t('imageStudio.settings.linkedAccountUrl', { url: apiBaseUrl })}</span>
                <span>{t('imageStudio.settings.linkedAccountHint')}</span>
              </div>
            ) : (
              <>
                <label className="image-studio-field">
                  <span>{t('imageStudio.settings.baseUrlLabel')}</span>
                  <input
                    type="url"
                    data-image-studio-base-url-input="true"
                    value={apiBaseUrl}
                    placeholder={t('imageStudio.settings.baseUrlPlaceholder')}
                    onChange={(e) => {
                      setApiBaseUrl(e.target.value);
                      resetProbeState();
                    }}
                  />
                </label>

                <label className="image-studio-field">
                  <span>{t('imageStudio.settings.apiKeyLabel')}</span>
                  <div className="image-studio-key-row">
                    <input
                      type="password"
                      autoComplete="off"
                      data-image-studio-api-key-input="true"
                      value={apiKeyInput}
                      placeholder={keyPlaceholder}
                      onChange={(e) => {
                        setApiKeyInput(e.target.value);
                        setClearApiKey(false);
                        resetProbeState();
                      }}
                    />
                    {currentCfg.apiKeyConfigured && !clearApiKey ? (
                      <button
                        type="button"
                        className="button button--ghost button--small"
                        onClick={() => {
                          setClearApiKey(true);
                          setApiKeyInput('');
                          resetProbeState();
                        }}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        <span>{t('imageStudio.settings.clearKey')}</span>
                      </button>
                    ) : null}
                  </div>
                </label>

                <label className="image-studio-field">
                  <span>{t('imageStudio.settings.reuseEndpointLabel')}</span>
                  <select
                    data-image-studio-endpoint-select="true"
                    value={modelEndpointId}
                    onChange={(e) => {
                      setModelEndpointId(e.target.value);
                      if (e.target.value) setProviderAccountId(null);
                      resetProbeState();
                    }}
                  >
                    <option value="">{t('imageStudio.settings.reuseEndpointNone')}</option>
                    {modelEndpoints
                      .filter((ep) =>
                        provider === 'openai-compatible'
                          ? ep.protocol.startsWith('openai-')
                          : ep.protocol === 'gemini-generate-content',
                      )
                      .map((ep) => (
                        <option key={ep.id} value={ep.id}>
                          {ep.displayName} ({ep.available ? t('imageStudio.settings.endpointReady') : t('imageStudio.settings.endpointUnavailable')})
                        </option>
                      ))}
                  </select>
                </label>
              </>
            )}
          </section>

          <section className="image-studio-step" data-image-studio-step="2">
            <header className="image-studio-step__head">
              <span className="image-studio-step__num">2</span>
              <h4 className="image-studio-step__title">{t('imageStudio.settings.step2Title')}</h4>
            </header>

            <div className="image-studio-discover-row">
              <button
                type="button"
                className="button button--ghost button--small"
                disabled={discovering}
                data-image-studio-discover-models="true"
                onClick={() => void handleDiscover()}
              >
                {discovering ? <Spinner size={12} /> : <Search size={12} aria-hidden="true" />}
                <span>
                  {discovering ? t('imageStudio.settings.discovering') : t('imageStudio.settings.discoverBtn')}
                </span>
              </button>
              <span className="image-studio-discover-meta">
                {discoverSource
                  ? t('imageStudio.settings.discoverCount', {
                      total: discoveredModels.length,
                      imageCount: imageModels.length,
                      source: discoverSource,
                    })
                  : t('imageStudio.settings.discoverIdle')}
              </span>
            </div>

            {discoverError ? (
              <p className="image-studio-cache-note" role="alert">
                {discoverFromCache
                  ? t('imageStudio.settings.discoverCacheWarning', { error: discoverError })
                  : t('imageStudio.settings.discoverError', { error: discoverError })}
              </p>
            ) : null}

            {discoveredModels.length > 0 ? (
              <label className="image-studio-field">
                <span>{t('imageStudio.settings.modelSelectLabel')}</span>
                <select
                  data-image-studio-model-select="true"
                  value={selectedModelInList ? model : '__custom__'}
                  onChange={(e) => {
                    if (e.target.value !== '__custom__') handleModelChange(e.target.value);
                  }}
                >
                  {imageModels.length > 0 ? (
                    <optgroup label={t('imageStudio.settings.modelGroupImage')}>
                      {imageModels.map((entry) => (
                        <option key={entry.id} value={entry.id}>
                          {entry.id}
                        </option>
                      ))}
                    </optgroup>
                  ) : null}
                  {otherModels.length > 0 ? (
                    <optgroup label={t('imageStudio.settings.modelGroupOther')}>
                      {otherModels.map((entry) => (
                        <option key={entry.id} value={entry.id}>
                          {entry.id}
                        </option>
                      ))}
                    </optgroup>
                  ) : null}
                  <option value="__custom__">{t('imageStudio.settings.modelCustomOption')}</option>
                </select>
              </label>
            ) : null}

            <label className="image-studio-field">
              <span>{t('imageStudio.settings.modelLabel')}</span>
              <input
                type="text"
                data-image-studio-model-input="true"
                value={model}
                placeholder={t('imageStudio.settings.modelPlaceholder')}
                onChange={(e) => handleModelChange(e.target.value)}
              />
            </label>
          </section>

          <section className="image-studio-step" data-image-studio-step="3">
            <header className="image-studio-step__head">
              <span className="image-studio-step__num">3</span>
              <h4 className="image-studio-step__title">{t('imageStudio.settings.step3Title')}</h4>
            </header>

            {recommendation && confidenceBadge ? (
              <div
                className="image-studio-recommend-box"
                data-image-studio-recommendation={recommendation.protocol}
              >
                <div className="image-studio-recommend-box__row">
                  <span>
                    <Sparkles size={12} aria-hidden="true" />{' '}
                    <strong>
                      {t('imageStudio.settings.recommendTitle', {
                        protocol: protocolShort(t, recommendation.protocol),
                      })}
                    </strong>
                  </span>
                  <span className={confidenceBadge.cls}>{confidenceBadge.text}</span>
                </div>
                <span>{recommendation.reason}</span>
                <div>
                  {provider !== recommendation.protocol ? (
                    <button
                      type="button"
                      className="button button--ghost button--small"
                      data-image-studio-apply-recommendation="true"
                      onClick={() => applyProtocol(recommendation.protocol)}
                    >
                      {t('imageStudio.settings.recommendApply')}
                    </button>
                  ) : (
                    <span className="image-studio-discover-meta">
                      {t('imageStudio.settings.recommendApplied')}
                    </span>
                  )}
                </div>
              </div>
            ) : null}

            <label className="image-studio-field">
              <span>{t('imageStudio.settings.providerLabel')}</span>
              <select
                data-image-studio-protocol-select="true"
                value={provider}
                onChange={(e) => applyProtocol(e.target.value as ImageStudioProviderId)}
              >
                <option value="openai-compatible">
                  {t('imageStudio.provider.openaiCompatible')}
                </option>
                <option value="gemini-imagen">{t('imageStudio.provider.geminiImagen')}</option>
                <option value="gemini-generate">
                  {t('imageStudio.provider.geminiGenerate')}
                </option>
              </select>
            </label>
          </section>

          <section className="image-studio-step" data-image-studio-step="4">
            <header className="image-studio-step__head">
              <span className="image-studio-step__num">4</span>
              <h4 className="image-studio-step__title">{t('imageStudio.settings.step4Title')}</h4>
            </header>

            <ImageStudioProtocolTestBox
              protocol={provider}
              testing={testing}
              result={testResult}
              onRunTest={() => void handleTestProtocol()}
              onSwitchProtocol={(next) => applyProtocol(next)}
            />
          </section>

          {error ? (
            <div className="image-studio-error" role="alert">
              {error}
            </div>
          ) : null}
          {notice ? (
            <div className="image-studio-notice" role="status">
              {notice}
            </div>
          ) : null}

          <div className="image-studio-drawer-actions">
            <button
              type="button"
              className="button button--ghost button--small"
              onClick={onClose}
            >
              {t('imageStudio.settings.close')}
            </button>
            <button
              type="submit"
              className="button button--accent button--small"
              disabled={saving}
              data-image-studio-save-settings="true"
            >
              {saving ? <Spinner size={12} /> : null}
              <span>
                {saving ? t('imageStudio.settings.saving') : t('imageStudio.settings.save')}
              </span>
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
}
