import { useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  CheckCircle2,
  Code2,
  Download,
  FileJson,
  Package,
  Sparkles,
  Upload,
  Wrench,
  XCircle,
} from 'lucide-react';
import {
  api,
  ApiError,
  type PluginCatalogEntry,
  type PluginValidateResponse,
} from '../../../lib/api';
import {
  countPluginContributions,
  createManifestTemplateSkeleton,
  PLUGIN_MANIFEST_MAX_BYTES,
  utf8ByteLength,
} from '../../../lib/pluginContributions';
import { Spinner } from '../../../components/ui';
import { useT } from '../../../i18n/store';
import {
  CAPABILITY_LABEL_KEYS,
  localizePluginDescription,
  localizePluginName,
  pluginErrorMessage,
} from './pluginLabels';

export const PLUGIN_BUNDLE_SCHEMA = 'sovrel-plugin-bundle-v1' as const;
const MAX_BUNDLE_IMPORT_ITEMS = 64;

export interface PluginBundlePayload {
  schemaVersion: typeof PLUGIN_BUNDLE_SCHEMA;
  exportedAt: string;
  plugins: Record<string, unknown>[];
}

export interface BundlePreviewItem {
  index: number;
  manifest: unknown;
  result: PluginValidateResponse;
}

export function buildPluginBundleJson(
  entries: readonly PluginCatalogEntry[],
  installedOnly: boolean,
): { json: string; count: number } {
  const selected = installedOnly ? entries.filter((entry) => entry.installed) : [...entries];
  const payload: PluginBundlePayload = {
    schemaVersion: PLUGIN_BUNDLE_SCHEMA,
    exportedAt: new Date().toISOString(),
    plugins: selected.map((entry) => entry.manifest),
  };
  return { json: JSON.stringify(payload, null, 2), count: selected.length };
}

export function parsePluginBundleInput(
  raw: string,
): { ok: true; manifests: unknown[] } | { ok: false; reason: 'json' | 'empty'; detail?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    return {
      ok: false,
      reason: 'json',
      detail: cause instanceof Error ? cause.message : String(cause),
    };
  }
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { plugins?: unknown }).plugins)
      ? (parsed as { plugins: unknown[] }).plugins
      : null;
  if (!items || items.length === 0) return { ok: false, reason: 'empty' };
  return { ok: true, manifests: items.slice(0, MAX_BUNDLE_IMPORT_ITEMS) };
}

function triggerBundleDownload(json: string, filename: string): void {
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') return;
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(href);
}

export interface CatalogStudioTabProps {
  catalog: readonly PluginCatalogEntry[];
  onInstalled: () => Promise<void>;
  /** Optional initial JSON text for deterministic SSR/unit tests. */
  initialStudioJson?: string;
}

/**
 * ADR 0027 §3 & §4.2–4.3: Curated static starter catalog (zero remote fetches),
 * Bundle JSON export/import preview, and interactive Manifest Studio.
 */
export function CatalogStudioTab({
  catalog,
  onInstalled,
  initialStudioJson = '',
}: CatalogStudioTabProps) {
  const { t } = useT();
  const [installingCatalogId, setInstallingCatalogId] = useState<string | null>(null);
  const [catalogNotice, setCatalogNotice] = useState('');
  const [catalogError, setCatalogError] = useState('');

  const [studioText, setStudioText] = useState(
    () => initialStudioJson || JSON.stringify(createManifestTemplateSkeleton(), null, 2),
  );
  const [overwrite, setOverwrite] = useState(false);
  const [validating, setValidating] = useState(false);
  const [installingStudio, setInstallingStudio] = useState(false);
  const [validation, setValidation] = useState<PluginValidateResponse | null>(null);
  const [studioError, setStudioError] = useState('');
  const [studioNotice, setStudioNotice] = useState('');

  const [bundleText, setBundleText] = useState('');
  const [bundleValidating, setBundleValidating] = useState(false);
  const [bundleInstalling, setBundleInstalling] = useState(false);
  const [bundlePreview, setBundlePreview] = useState<BundlePreviewItem[] | null>(null);
  const [bundleError, setBundleError] = useState('');
  const [bundleNotice, setBundleNotice] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);

  const byteCount = useMemo(() => utf8ByteLength(studioText), [studioText]);
  const bytesOverLimit = byteCount > PLUGIN_MANIFEST_MAX_BYTES;
  const installedCount = useMemo(() => catalog.filter((entry) => entry.installed).length, [catalog]);
  const validBundleItems = useMemo(
    () => (bundlePreview ?? []).filter((item) => item.result.valid && item.result.plugin),
    [bundlePreview],
  );

  const formatInstallNotice = (name: string, id: string, overwritten: boolean) =>
    t(overwritten ? 'shell.plugins.catalogOverwriteSuccess' : 'shell.plugins.catalogInstallSuccess', {
      name,
      id,
    });

  const handleInstallCatalog = async (entry: PluginCatalogEntry) => {
    setInstallingCatalogId(entry.id);
    setCatalogError('');
    setCatalogNotice('');
    try {
      const result = await api.installPlugin({ catalogId: entry.id, overwrite: entry.installed });
      await onInstalled();
      setCatalogNotice(
        formatInstallNotice(
          localizePluginName(result.plugin.id, result.plugin.displayName, t),
          result.plugin.id,
          result.overwritten,
        ),
      );
    } catch (cause) {
      setCatalogError(pluginErrorMessage(cause, t('shell.plugins.catalogInstallError')));
    } finally {
      setInstallingCatalogId(null);
    }
  };

  const resetStudioWith = (text: string) => {
    setStudioText(text);
    setValidation(null);
    setStudioError('');
    setStudioNotice('');
    editorRef.current?.focus({ preventScroll: true });
    editorRef.current?.scrollIntoView({ block: 'center' });
  };

  const parseStudioManifest = (): { ok: true; value: unknown } | { ok: false } => {
    try {
      return { ok: true, value: JSON.parse(studioText) as unknown };
    } catch (cause) {
      setStudioError(
        t('shell.plugins.studioJsonError', {
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
      );
      setValidation(null);
      return { ok: false };
    }
  };

  const handleFormatJson = () => {
    const parsed = parseStudioManifest();
    if (!parsed.ok) return;
    setStudioText(JSON.stringify(parsed.value, null, 2));
    setStudioError('');
  };

  const handleValidate = async () => {
    setStudioError('');
    setStudioNotice('');
    const parsed = parseStudioManifest();
    if (!parsed.ok) return;
    setValidating(true);
    try {
      setValidation(await api.validatePlugin(parsed.value));
    } catch (cause) {
      setValidation(null);
      setStudioError(pluginErrorMessage(cause, t('shell.plugins.studioValidateError')));
    } finally {
      setValidating(false);
    }
  };

  const handleInstallFromStudio = async () => {
    if (!validation?.valid) return;
    const parsed = parseStudioManifest();
    if (!parsed.ok) return;
    setInstallingStudio(true);
    setStudioError('');
    setStudioNotice('');
    try {
      const result = await api.installPlugin({ manifest: parsed.value, overwrite });
      await onInstalled();
      setStudioNotice(
        formatInstallNotice(
          localizePluginName(result.plugin.id, result.plugin.displayName, t),
          result.plugin.id,
          result.overwritten,
        ),
      );
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        const conflictId =
          typeof cause.payload?.id === 'string' ? cause.payload.id : validation.plugin?.id ?? '';
        setStudioError(t('shell.plugins.studioInstallConflict', { id: conflictId }));
      } else {
        setStudioError(pluginErrorMessage(cause, t('shell.plugins.studioInstallError')));
      }
    } finally {
      setInstallingStudio(false);
    }
  };

  const handleExportBundle = (installedOnly: boolean) => {
    const { json, count } = buildPluginBundleJson(catalog, installedOnly);
    setBundleText(json);
    setBundlePreview(null);
    setBundleError('');
    setBundleNotice(t('onboarding.bundle.exportedNotice', { count }));
    triggerBundleDownload(
      json,
      installedOnly ? 'sovrel-installed-plugins-bundle.json' : 'sovrel-starter-plugins-bundle.json',
    );
  };

  const handleLoadBundleFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    void file.text().then((content) => {
      setBundleText(content);
      setBundlePreview(null);
      setBundleError('');
      setBundleNotice('');
    });
    event.target.value = '';
  };

  const handleValidateBundle = async () => {
    setBundleError('');
    setBundleNotice('');
    const parsed = parsePluginBundleInput(bundleText);
    if (!parsed.ok) {
      setBundlePreview(null);
      setBundleError(
        parsed.reason === 'json'
          ? t('onboarding.bundle.parseError', { detail: parsed.detail ?? '' })
          : t('onboarding.bundle.emptyError'),
      );
      return;
    }
    setBundleValidating(true);
    try {
      const results: BundlePreviewItem[] = [];
      for (let i = 0; i < parsed.manifests.length; i += 1) {
        const manifest = parsed.manifests[i];
        results.push({ index: i, manifest, result: await api.validatePlugin(manifest) });
      }
      setBundlePreview(results);
      const validCount = results.filter((item) => item.result.valid).length;
      setBundleNotice(
        t('onboarding.bundle.previewSummary', { valid: validCount, invalid: results.length - validCount }),
      );
    } catch (cause) {
      setBundlePreview(null);
      setBundleError(pluginErrorMessage(cause, t('shell.plugins.studioValidateError')));
    } finally {
      setBundleValidating(false);
    }
  };

  const handleInstallBundle = async () => {
    if (validBundleItems.length === 0) return;
    setBundleInstalling(true);
    setBundleError('');
    setBundleNotice('');
    let installed = 0;
    let failed = 0;
    try {
      for (const item of validBundleItems) {
        try {
          await api.installPlugin({ manifest: item.manifest, overwrite });
          installed += 1;
        } catch {
          failed += 1;
        }
      }
      if (installed > 0) await onInstalled();
      setBundleNotice(t('onboarding.bundle.installSummary', { installed, failed }));
    } finally {
      setBundleInstalling(false);
    }
  };

  const previewCounts = validation?.plugin ? countPluginContributions(validation.plugin) : null;

  return (
    <div className="activity-canvas-grid activity-canvas-grid--two">
      <section className="canvas-card canvas-card--wide" aria-label={t('shell.plugins.catalogTitle')} data-testid="plugin-starter-catalog">
        <header className="canvas-card__head">
          <div className="canvas-card__title-group">
            <Sparkles size={14} aria-hidden="true" />
            <h2 className="canvas-card__title">{t('shell.plugins.catalogTitle')}</h2>
          </div>
          <span className="canvas-chip">{t('shell.plugins.catalogCount', { count: catalog.length })}</span>
        </header>

        <p className="canvas-note">{t('shell.plugins.catalogSubtitle')}</p>
        {catalogError ? <div className="field-error">{catalogError}</div> : null}
        {catalogNotice ? <div className="plugin-status-banner">{catalogNotice}</div> : null}

        {catalog.length === 0 ? (
          <p className="canvas-note">{t('shell.plugins.catalogEmpty')}</p>
        ) : (
          <div className="plugin-manifest-grid">
            {catalog.map((entry) => {
              const busy = installingCatalogId === entry.id;
              return (
                <article className="plugin-manifest-card" key={entry.id} data-catalog-id={entry.id}>
                  <div className="plugin-manifest-card__head">
                    <div className="plugin-manifest-card__identity">
                      <div className="plugin-manifest-card__title-row">
                        <span className="plugin-manifest-card__name">
                          {localizePluginName(entry.id, entry.displayName, t)}
                        </span>
                        <code className="canvas-code">{entry.id}</code>
                        <span className="canvas-chip">v{entry.version}</span>
                      </div>
                      <p className="plugin-manifest-card__desc">
                        {localizePluginDescription(entry.id, entry.description, t)}
                      </p>
                    </div>
                    {entry.installed ? (
                      <span className="canvas-chip canvas-chip--ok">{t('shell.plugins.catalogInstalled')}</span>
                    ) : null}
                  </div>
                  <div className="plugin-manifest-card__caps">
                    <span className="canvas-chip">
                      {entry.entrySlot === 'collab' ? t('shell.plugins.slotCollab') : t('shell.plugins.slotExtensions')}
                    </span>
                    {entry.capabilities.map((cap) => (
                      <span className="canvas-chip canvas-chip--accent" key={cap}>{t(CAPABILITY_LABEL_KEYS[cap])}</span>
                    ))}
                  </div>
                  <div className="plugin-manifest-card__foot">
                    <div className="canvas-row__actions">
                      <button
                        type="button"
                        className={`button button--small${entry.installed ? ' button--ghost' : ' button--accent'}`}
                        disabled={busy}
                        data-catalog-install={entry.id}
                        onClick={() => void handleInstallCatalog(entry)}
                      >
                        {busy ? <Spinner size={12} /> : <Download size={12} aria-hidden="true" />}
                        <span>
                          {busy ? t('shell.plugins.catalogInstalling') : entry.installed ? t('shell.plugins.catalogReinstall') : t('shell.plugins.catalogInstall')}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="button button--small button--ghost"
                        data-catalog-edit={entry.id}
                        onClick={() => resetStudioWith(JSON.stringify(entry.manifest, null, 2))}
                      >
                        <Code2 size={12} aria-hidden="true" />
                        <span>{t('shell.plugins.catalogLoadStudio')}</span>
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className="canvas-card canvas-card--wide" aria-label={t('onboarding.bundle.title')} data-testid="plugin-bundle-studio">
        <header className="canvas-card__head">
          <div className="canvas-card__title-group">
            <Package size={14} aria-hidden="true" />
            <h2 className="canvas-card__title">{t('onboarding.bundle.title')}</h2>
          </div>
          <div className="canvas-row__actions">
            <button type="button" className="button button--small button--ghost" disabled={installedCount === 0} data-testid="plugin-bundle-export-installed" onClick={() => handleExportBundle(true)}>
              <Download size={12} aria-hidden="true" />
              <span>{t('onboarding.bundle.exportInstalled')}</span>
            </button>
            <button type="button" className="button button--small button--ghost" disabled={catalog.length === 0} data-testid="plugin-bundle-export-all" onClick={() => handleExportBundle(false)}>
              <Download size={12} aria-hidden="true" />
              <span>{t('onboarding.bundle.exportAll')}</span>
            </button>
            <button type="button" className="button button--small button--ghost" onClick={() => fileInputRef.current?.click()}>
              <Upload size={12} aria-hidden="true" />
              <span>{t('onboarding.bundle.importFile')}</span>
            </button>
            <input ref={fileInputRef} type="file" accept=".json,application/json" hidden onChange={handleLoadBundleFile} />
          </div>
        </header>

        <p className="canvas-note">{t('onboarding.bundle.subtitle')}</p>
        <textarea
          className="plugin-studio-editor"
          rows={6}
          spellCheck={false}
          aria-label={t('onboarding.bundle.editorLabel')}
          placeholder={t('onboarding.bundle.placeholder')}
          data-testid="plugin-bundle-editor"
          value={bundleText}
          onChange={(event) => {
            setBundleText(event.target.value);
            if (bundlePreview) setBundlePreview(null);
            if (bundleError) setBundleError('');
            if (bundleNotice) setBundleNotice('');
          }}
        />
        {bundleError ? <div className="field-error">{bundleError}</div> : null}
        {bundleNotice ? <div className="plugin-status-banner">{bundleNotice}</div> : null}

        <div className="plugin-studio-actions">
          <button type="button" className="button button--small" disabled={bundleValidating || !bundleText.trim()} data-testid="plugin-bundle-validate" onClick={() => void handleValidateBundle()}>
            {bundleValidating ? <Spinner size={12} /> : <CheckCircle2 size={12} aria-hidden="true" />}
            <span>{bundleValidating ? t('onboarding.bundle.validating') : t('onboarding.bundle.validate')}</span>
          </button>
          <button type="button" className="button button--small button--accent" disabled={validBundleItems.length === 0 || bundleInstalling} data-testid="plugin-bundle-install" onClick={() => void handleInstallBundle()}>
            {bundleInstalling ? <Spinner size={12} /> : <Download size={12} aria-hidden="true" />}
            <span>{bundleInstalling ? t('onboarding.bundle.installing') : t('onboarding.bundle.installValid', { count: validBundleItems.length })}</span>
          </button>
        </div>

        {bundlePreview ? (
          <div className="plugin-diagnostics-list" data-testid="plugin-bundle-preview">
            {bundlePreview.map((item) => {
              const rawId =
                item.result.plugin?.id ??
                (item.manifest && typeof item.manifest === 'object' && typeof (item.manifest as { id?: unknown }).id === 'string'
                  ? (item.manifest as { id: string }).id
                  : `#${item.index + 1}`);
              return (
                <div className="plugin-diagnostic-row" key={`${rawId}-${item.index}`}>
                  <code className="canvas-code">{rawId}</code>
                  <span className={`canvas-chip${item.result.valid ? ' canvas-chip--ok' : ' canvas-chip--danger'}`}>
                    {item.result.valid ? t('onboarding.bundle.itemValid') : t('onboarding.bundle.itemInvalid')}
                  </span>
                  <span className="plugin-diagnostic-row__detail">
                    {item.result.valid ? item.result.plugin?.displayName ?? rawId : item.result.errors[0]?.message ?? item.result.errors[0]?.code ?? ''}
                  </span>
                </div>
              );
            })}
          </div>
        ) : null}
      </section>

      <section className="canvas-card canvas-card--wide" aria-label={t('shell.plugins.studioTitle')} data-testid="plugin-manifest-studio">
        <header className="canvas-card__head">
          <div className="canvas-card__title-group">
            <FileJson size={14} aria-hidden="true" />
            <h2 className="canvas-card__title">{t('shell.plugins.studioTitle')}</h2>
          </div>
          <span className={`canvas-chip${bytesOverLimit ? ' canvas-chip--danger' : ''}`}>
            {t('shell.plugins.studioBytes', { bytes: byteCount, max: PLUGIN_MANIFEST_MAX_BYTES })}
          </span>
        </header>

        <p className="canvas-note">{t('shell.plugins.studioSubtitle')}</p>
        <div className="plugin-studio-toolbar">
          <div className="canvas-row__actions">
            <button type="button" className="button button--small button--ghost" onClick={() => resetStudioWith(JSON.stringify(createManifestTemplateSkeleton(), null, 2))}>
              <Wrench size={12} aria-hidden="true" />
              <span>{t('shell.plugins.studioNewSkeleton')}</span>
            </button>
            <button type="button" className="button button--small button--ghost" onClick={handleFormatJson}>
              <span>{t('shell.plugins.studioFormat')}</span>
            </button>
          </div>
          <label className="plugin-studio-overwrite">
            <input type="checkbox" checked={overwrite} onChange={(event) => setOverwrite(event.target.checked)} />
            <span>{t('shell.plugins.studioOverwrite')}</span>
          </label>
        </div>

        <textarea
          ref={editorRef}
          className="plugin-studio-editor"
          rows={14}
          spellCheck={false}
          aria-label={t('shell.plugins.studioEditorLabel')}
          placeholder={t('shell.plugins.studioPlaceholder')}
          value={studioText}
          onChange={(event) => {
            setStudioText(event.target.value);
            if (validation) setValidation(null);
            if (studioError) setStudioError('');
            if (studioNotice) setStudioNotice('');
          }}
        />
        {bytesOverLimit ? <div className="field-error">{t('shell.plugins.studioBytesOver')}</div> : null}
        {studioError ? <div className="field-error">{studioError}</div> : null}
        {studioNotice ? <div className="plugin-status-banner">{studioNotice}</div> : null}

        <div className="plugin-studio-actions">
          <button type="button" className="button button--small" disabled={validating || bytesOverLimit} data-testid="plugin-studio-validate" onClick={() => void handleValidate()}>
            {validating ? <Spinner size={12} /> : <CheckCircle2 size={12} aria-hidden="true" />}
            <span>{validating ? t('shell.plugins.studioValidating') : t('shell.plugins.studioValidate')}</span>
          </button>
          <button type="button" className="button button--small button--accent" disabled={!validation?.valid || installingStudio || bytesOverLimit} data-testid="plugin-studio-install" onClick={() => void handleInstallFromStudio()}>
            {installingStudio ? <Spinner size={12} /> : <Download size={12} aria-hidden="true" />}
            <span>{t('shell.plugins.studioInstall')}</span>
          </button>
        </div>

        {validation ? (
          validation.valid && validation.plugin ? (
            <div className="plugin-studio-result plugin-studio-result--valid" data-testid="plugin-studio-valid-preview">
              <div className="plugin-studio-result__head">
                <CheckCircle2 size={14} aria-hidden="true" />
                <span>{t('shell.plugins.studioValidBanner')}</span>
              </div>
              <div className="plugin-manifest-card__title-row">
                <span className="plugin-manifest-card__name">{validation.plugin.displayName}</span>
                <code className="canvas-code">{validation.plugin.id}</code>
                <span className="canvas-chip">v{validation.plugin.version}</span>
                <span className="canvas-chip">{validation.plugin.schemaVersion}</span>
                {previewCounts && previewCounts.total > 0 ? (
                  <span className="canvas-chip canvas-chip--accent">
                    {t('shell.plugins.contributionsSummary', { count: previewCounts.total })}
                  </span>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="plugin-studio-result plugin-studio-result--invalid" data-testid="plugin-studio-errors">
              <div className="plugin-studio-result__head">
                <XCircle size={14} aria-hidden="true" />
                <span>{t('shell.plugins.studioInvalidBanner', { count: validation.errors.length })}</span>
              </div>
              <div className="plugin-diagnostics-list">
                {validation.errors.map((issue, idx) => (
                  <div className="plugin-diagnostic-row" key={`${issue.path}:${issue.code}:${idx}`}>
                    <code className="canvas-code">{issue.path}</code>
                    <code className="canvas-code">{issue.code}</code>
                    <span className="plugin-diagnostic-row__detail">{issue.message}</span>
                  </div>
                ))}
              </div>
            </div>
          )
        ) : null}
      </section>
    </div>
  );
}
