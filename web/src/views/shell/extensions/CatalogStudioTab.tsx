import { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Code2,
  Download,
  FileJson,
  Sparkles,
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
import { CAPABILITY_LABEL_KEYS, pluginErrorMessage } from './pluginLabels';

export interface CatalogStudioTabProps {
  catalog: readonly PluginCatalogEntry[];
  onInstalled: () => Promise<void>;
  /** Optional initial JSON text for deterministic SSR/unit tests. */
  initialStudioJson?: string;
}

/**
 * ADR 0027 §3 & §4.2–4.3: Curated static starter catalog (zero remote fetches)
 * and interactive Manifest Studio with dry-run validation and controlled local
 * installation.
 */
export function CatalogStudioTab({
  catalog,
  onInstalled,
  initialStudioJson = '',
}: CatalogStudioTabProps) {
  const { t } = useT();
  const [installingCatalogId, setInstallingCatalogId] = useState<string | null>(
    null,
  );
  const [catalogNotice, setCatalogNotice] = useState('');
  const [catalogError, setCatalogError] = useState('');

  const [studioText, setStudioText] = useState(
    () =>
      initialStudioJson ||
      JSON.stringify(createManifestTemplateSkeleton(), null, 2),
  );
  const [overwrite, setOverwrite] = useState(false);
  const [validating, setValidating] = useState(false);
  const [installingStudio, setInstallingStudio] = useState(false);
  const [validation, setValidation] = useState<PluginValidateResponse | null>(
    null,
  );
  const [studioError, setStudioError] = useState('');
  const [studioNotice, setStudioNotice] = useState('');

  const byteCount = useMemo(() => utf8ByteLength(studioText), [studioText]);
  const bytesOverLimit = byteCount > PLUGIN_MANIFEST_MAX_BYTES;

  const handleInstallCatalog = async (entry: PluginCatalogEntry) => {
    setInstallingCatalogId(entry.id);
    setCatalogError('');
    setCatalogNotice('');
    try {
      const result = await api.installPlugin({
        catalogId: entry.id,
        overwrite: entry.installed,
      });
      await onInstalled();
      setCatalogNotice(
        result.overwritten
          ? t('shell.plugins.catalogOverwriteSuccess', {
              name: result.plugin.displayName,
              id: result.plugin.id,
            })
          : t('shell.plugins.catalogInstallSuccess', {
              name: result.plugin.displayName,
              id: result.plugin.id,
            }),
      );
    } catch (cause) {
      setCatalogError(
        pluginErrorMessage(cause, t('shell.plugins.catalogInstallError')),
      );
    } finally {
      setInstallingCatalogId(null);
    }
  };

  const handleLoadIntoStudio = (entry: PluginCatalogEntry) => {
    setStudioText(JSON.stringify(entry.manifest, null, 2));
    setValidation(null);
    setStudioError('');
    setStudioNotice('');
  };

  const handleInsertSkeleton = () => {
    setStudioText(JSON.stringify(createManifestTemplateSkeleton(), null, 2));
    setValidation(null);
    setStudioError('');
    setStudioNotice('');
  };

  const handleFormatJson = () => {
    try {
      const parsed = JSON.parse(studioText) as unknown;
      setStudioText(JSON.stringify(parsed, null, 2));
      setStudioError('');
    } catch (cause) {
      setStudioError(
        t('shell.plugins.studioJsonError', {
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
      );
    }
  };

  const parseStudioManifest = (): { ok: true; value: unknown } | { ok: false } => {
    try {
      const parsed = JSON.parse(studioText) as unknown;
      return { ok: true, value: parsed };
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

  const handleValidate = async () => {
    setStudioError('');
    setStudioNotice('');
    const parsed = parseStudioManifest();
    if (!parsed.ok) return;
    setValidating(true);
    try {
      const result = await api.validatePlugin(parsed.value);
      setValidation(result);
    } catch (cause) {
      setValidation(null);
      setStudioError(
        pluginErrorMessage(cause, t('shell.plugins.studioValidateError')),
      );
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
      const result = await api.installPlugin({
        manifest: parsed.value,
        overwrite,
      });
      await onInstalled();
      setStudioNotice(
        result.overwritten
          ? t('shell.plugins.catalogOverwriteSuccess', {
              name: result.plugin.displayName,
              id: result.plugin.id,
            })
          : t('shell.plugins.catalogInstallSuccess', {
              name: result.plugin.displayName,
              id: result.plugin.id,
            }),
      );
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        const conflictId =
          typeof cause.payload?.id === 'string'
            ? cause.payload.id
            : validation.plugin?.id ?? '';
        setStudioError(
          t('shell.plugins.studioInstallConflict', { id: conflictId }),
        );
      } else {
        setStudioError(
          pluginErrorMessage(cause, t('shell.plugins.studioInstallError')),
        );
      }
    } finally {
      setInstallingStudio(false);
    }
  };

  const previewCounts = validation?.plugin
    ? countPluginContributions(validation.plugin)
    : null;

  return (
    <div className="activity-canvas-grid activity-canvas-grid--two">
      <section
        className="canvas-card canvas-card--wide"
        aria-label={t('shell.plugins.catalogTitle')}
        data-testid="plugin-starter-catalog"
      >
        <header className="canvas-card__head">
          <div className="canvas-card__title-group">
            <Sparkles size={14} aria-hidden="true" />
            <h2 className="canvas-card__title">
              {t('shell.plugins.catalogTitle')}
            </h2>
          </div>
          <span className="canvas-chip">
            {t('shell.plugins.catalogCount', { count: catalog.length })}
          </span>
        </header>

        <p className="canvas-note">{t('shell.plugins.catalogSubtitle')}</p>

        {catalogError ? <div className="field-error">{catalogError}</div> : null}
        {catalogNotice ? (
          <div className="plugin-status-banner">{catalogNotice}</div>
        ) : null}

        {catalog.length === 0 ? (
          <p className="canvas-note">{t('shell.plugins.catalogEmpty')}</p>
        ) : (
          <div className="plugin-manifest-grid">
            {catalog.map((entry) => {
              const busy = installingCatalogId === entry.id;
              return (
                <article
                  className="plugin-manifest-card"
                  key={entry.id}
                  data-catalog-id={entry.id}
                >
                  <div className="plugin-manifest-card__head">
                    <div className="plugin-manifest-card__identity">
                      <div className="plugin-manifest-card__title-row">
                        <span className="plugin-manifest-card__name">
                          {entry.displayName}
                        </span>
                        <code className="canvas-code">{entry.id}</code>
                        <span className="canvas-chip">v{entry.version}</span>
                      </div>
                      <p className="plugin-manifest-card__desc">
                        {entry.description}
                      </p>
                    </div>
                    {entry.installed ? (
                      <span className="canvas-chip canvas-chip--ok">
                        {t('shell.plugins.catalogInstalled')}
                      </span>
                    ) : null}
                  </div>

                  <div className="plugin-manifest-card__caps">
                    <span className="canvas-chip">
                      {entry.entrySlot === 'collab'
                        ? t('shell.plugins.slotCollab')
                        : t('shell.plugins.slotExtensions')}
                    </span>
                    {entry.capabilities.map((cap) => (
                      <span
                        className="canvas-chip canvas-chip--accent"
                        key={cap}
                      >
                        {t(CAPABILITY_LABEL_KEYS[cap])}
                      </span>
                    ))}
                  </div>

                  <div className="plugin-manifest-card__foot">
                    <div className="canvas-row__actions">
                      <button
                        type="button"
                        className={`button button--small${
                          entry.installed ? ' button--ghost' : ' button--accent'
                        }`}
                        disabled={busy}
                        data-catalog-install={entry.id}
                        onClick={() => void handleInstallCatalog(entry)}
                      >
                        {busy ? (
                          <Spinner size={12} />
                        ) : (
                          <Download size={12} aria-hidden="true" />
                        )}
                        <span>
                          {busy
                            ? t('shell.plugins.catalogInstalling')
                            : entry.installed
                              ? t('shell.plugins.catalogReinstall')
                              : t('shell.plugins.catalogInstall')}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="button button--small button--ghost"
                        onClick={() => handleLoadIntoStudio(entry)}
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

      <section
        className="canvas-card canvas-card--wide"
        aria-label={t('shell.plugins.studioTitle')}
        data-testid="plugin-manifest-studio"
      >
        <header className="canvas-card__head">
          <div className="canvas-card__title-group">
            <FileJson size={14} aria-hidden="true" />
            <h2 className="canvas-card__title">
              {t('shell.plugins.studioTitle')}
            </h2>
          </div>
          <span
            className={`canvas-chip${bytesOverLimit ? ' canvas-chip--danger' : ''}`}
          >
            {t('shell.plugins.studioBytes', {
              bytes: byteCount,
              max: PLUGIN_MANIFEST_MAX_BYTES,
            })}
          </span>
        </header>

        <p className="canvas-note">{t('shell.plugins.studioSubtitle')}</p>

        <div className="plugin-studio-toolbar">
          <div className="canvas-row__actions">
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={handleInsertSkeleton}
            >
              <Wrench size={12} aria-hidden="true" />
              <span>{t('shell.plugins.studioNewSkeleton')}</span>
            </button>
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={handleFormatJson}
            >
              <span>{t('shell.plugins.studioFormat')}</span>
            </button>
          </div>
          <label className="plugin-studio-overwrite">
            <input
              type="checkbox"
              checked={overwrite}
              onChange={(event) => setOverwrite(event.target.checked)}
            />
            <span>{t('shell.plugins.studioOverwrite')}</span>
          </label>
        </div>

        <textarea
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

        {bytesOverLimit ? (
          <div className="field-error">{t('shell.plugins.studioBytesOver')}</div>
        ) : null}
        {studioError ? <div className="field-error">{studioError}</div> : null}
        {studioNotice ? (
          <div className="plugin-status-banner">{studioNotice}</div>
        ) : null}

        <div className="plugin-studio-actions">
          <button
            type="button"
            className="button button--small"
            disabled={validating || bytesOverLimit}
            data-testid="plugin-studio-validate"
            onClick={() => void handleValidate()}
          >
            {validating ? (
              <Spinner size={12} />
            ) : (
              <CheckCircle2 size={12} aria-hidden="true" />
            )}
            <span>
              {validating
                ? t('shell.plugins.studioValidating')
                : t('shell.plugins.studioValidate')}
            </span>
          </button>

          <button
            type="button"
            className="button button--small button--accent"
            disabled={!validation?.valid || installingStudio || bytesOverLimit}
            data-testid="plugin-studio-install"
            onClick={() => void handleInstallFromStudio()}
          >
            {installingStudio ? (
              <Spinner size={12} />
            ) : (
              <Download size={12} aria-hidden="true" />
            )}
            <span>{t('shell.plugins.studioInstall')}</span>
          </button>
        </div>

        {validation ? (
          validation.valid && validation.plugin ? (
            <div
              className="plugin-studio-result plugin-studio-result--valid"
              data-testid="plugin-studio-valid-preview"
            >
              <div className="plugin-studio-result__head">
                <CheckCircle2 size={14} aria-hidden="true" />
                <span>{t('shell.plugins.studioValidBanner')}</span>
              </div>
              <div className="plugin-manifest-card__title-row">
                <span className="plugin-manifest-card__name">
                  {validation.plugin.displayName}
                </span>
                <code className="canvas-code">{validation.plugin.id}</code>
                <span className="canvas-chip">
                  v{validation.plugin.version}
                </span>
                <span className="canvas-chip">
                  {validation.plugin.schemaVersion}
                </span>
                {previewCounts && previewCounts.total > 0 ? (
                  <span className="canvas-chip canvas-chip--accent">
                    {t('shell.plugins.contributionsSummary', {
                      count: previewCounts.total,
                    })}
                  </span>
                ) : null}
              </div>
            </div>
          ) : (
            <div
              className="plugin-studio-result plugin-studio-result--invalid"
              data-testid="plugin-studio-errors"
            >
              <div className="plugin-studio-result__head">
                <XCircle size={14} aria-hidden="true" />
                <span>
                  {t('shell.plugins.studioInvalidBanner', {
                    count: validation.errors.length,
                  })}
                </span>
              </div>
              <div className="plugin-diagnostics-list">
                {validation.errors.map((issue, idx) => (
                  <div
                    className="plugin-diagnostic-row"
                    key={`${issue.path}:${issue.code}:${idx}`}
                  >
                    <code className="canvas-code">{issue.path}</code>
                    <code className="canvas-code">{issue.code}</code>
                    <span className="plugin-diagnostic-row__detail">
                      {issue.message}
                    </span>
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
