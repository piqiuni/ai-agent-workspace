import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import { ShieldCheck, Trash2, X } from 'lucide-react';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import './registerCatalogs';
import {
  api,
  ApiError,
  type ImageStudioProviderId,
  type ImageStudioSafeModelEndpoint,
  type ImageStudioSettingsPublic,
} from '../../lib/api';

export interface ImageStudioSettingsDrawerProps {
  open: boolean;
  settings: ImageStudioSettingsPublic | null;
  modelEndpoints?: readonly ImageStudioSafeModelEndpoint[];
  onClose: () => void;
  onSaved: (next: ImageStudioSettingsPublic) => void;
}

function errorText(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function ImageStudioSettingsDrawer({
  open,
  settings,
  modelEndpoints = [],
  onClose,
  onSaved,
}: ImageStudioSettingsDrawerProps) {
  const { t } = useT();
  const [provider, setProvider] = useState<ImageStudioProviderId>('openai-compatible');
  const [apiBaseUrl, setApiBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [modelEndpointId, setModelEndpointId] = useState<string>('');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open || !settings) return;
    const active = settings.activeProvider;
    setProvider(active);
    setApiBaseUrl(settings.providers[active].apiBaseUrl);
    setModel(settings.providers[active].model);
    setModelEndpointId(settings.providers[active].modelEndpointId ?? '');
    setApiKeyInput('');
    setClearApiKey(false);
    setNotice('');
    setError('');
  }, [open, settings]);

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

  const switchProvider = (next: ImageStudioProviderId) => {
    setProvider(next);
    setApiBaseUrl(settings.providers[next].apiBaseUrl);
    setModel(settings.providers[next].model);
    setModelEndpointId(settings.providers[next].modelEndpointId ?? '');
    setApiKeyInput('');
    setClearApiKey(false);
    setNotice('');
    setError('');
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setNotice('');
    setError('');
    try {
      const res = await api.updateImageStudioSettings({
        activeProvider: provider,
        provider,
        apiBaseUrl: apiBaseUrl.trim(),
        model: model.trim(),
        modelEndpointId: modelEndpointId.trim() || null,
        apiKey: apiKeyInput.trim() || undefined,
        clearApiKey: clearApiKey || undefined,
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

          <label className="image-studio-field">
            <span>{t('imageStudio.settings.reuseEndpointLabel')}</span>
            <select
              data-image-studio-endpoint-select="true"
              value={modelEndpointId}
              onChange={(e) => setModelEndpointId(e.target.value)}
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

          <label className="image-studio-field">
            <span>{t('imageStudio.settings.providerLabel')}</span>
            <select
              value={provider}
              onChange={(e) => switchProvider(e.target.value as ImageStudioProviderId)}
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

          <label className="image-studio-field">
            <span>{t('imageStudio.settings.baseUrlLabel')}</span>
            <input
              type="url"
              value={apiBaseUrl}
              placeholder={t('imageStudio.settings.baseUrlPlaceholder')}
              onChange={(e) => setApiBaseUrl(e.target.value)}
            />
          </label>

          <label className="image-studio-field">
            <span>{t('imageStudio.settings.modelLabel')}</span>
            <input
              type="text"
              value={model}
              placeholder={t('imageStudio.settings.modelPlaceholder')}
              onChange={(e) => setModel(e.target.value)}
            />
          </label>

          <label className="image-studio-field">
            <span>{t('imageStudio.settings.apiKeyLabel')}</span>
            <div className="image-studio-key-row">
              <input
                type="password"
                autoComplete="off"
                value={apiKeyInput}
                placeholder={keyPlaceholder}
                onChange={(e) => {
                  setApiKeyInput(e.target.value);
                  setClearApiKey(false);
                }}
              />
              {currentCfg.apiKeyConfigured && !clearApiKey ? (
                <button
                  type="button"
                  className="button button--ghost button--small"
                  onClick={() => {
                    setClearApiKey(true);
                    setApiKeyInput('');
                  }}
                >
                  <Trash2 size={12} aria-hidden="true" />
                  <span>{t('imageStudio.settings.clearKey')}</span>
                </button>
              ) : null}
            </div>
          </label>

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
