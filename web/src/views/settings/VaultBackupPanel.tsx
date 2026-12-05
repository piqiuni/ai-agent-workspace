import { useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import {
  Archive,
  Check,
  Copy,
  Download,
  FileJson,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import { FieldError, Spinner } from '../../components/ui';
import {
  ApiError,
  VAULT_MAX_BYTES,
  api,
  type VaultBundleV1,
  type VaultExportResponse,
  type VaultPreviewResponse,
  type VaultRestoreReport,
  type VaultRestoreSections,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import '../../i18n/vaultCatalogs';
import { VaultPreviewSection } from './VaultPreviewSection';

export interface VaultBackupPanelProps {
  onRestored?: () => void;
  initialPreview?: VaultPreviewResponse | null;
  initialReport?: VaultRestoreReport | null;
}

const DEFAULT_SECTIONS: Required<VaultRestoreSections> = {
  hosts: true,
  usageSettings: true,
  plugins: true,
  workspaces: true,
};

export function buildVaultFilename(exportedAtIso: string): string {
  const stamp = exportedAtIso
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
    .replace(/[^0-9A-Za-z]/g, '')
    .slice(0, 16);
  return `sovrel-vault-v1-${stamp || 'backup'}.json`;
}

export function triggerVaultJsonDownload(bundle: VaultBundleV1): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const serialized = `${JSON.stringify(bundle, null, 2)}\n`;
  const blob = new Blob([serialized], { type: 'application/json;charset=utf-8' });
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = buildVaultFilename(bundle.exportedAt);
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(href), 1_000);
}

export function parseVaultJsonInput(
  rawText: string,
): { ok: true; value: unknown } | { ok: false; code: 'empty' | 'too_large' | 'invalid_json' } {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false, code: 'empty' };
  const byteLen = new TextEncoder().encode(trimmed).byteLength;
  if (byteLen > VAULT_MAX_BYTES) return { ok: false, code: 'too_large' };
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { ok: false, code: 'invalid_json' };
  }
}

export function VaultBackupPanel({
  onRestored,
  initialPreview = null,
  initialReport = null,
}: VaultBackupPanelProps) {
  const { t } = useT();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState('');
  const [lastExport, setLastExport] = useState<VaultExportResponse | null>(null);
  const [copiedHash, setCopiedHash] = useState(false);

  const [rawJson, setRawJson] = useState('');
  const [loadedFileName, setLoadedFileName] = useState('');
  const [dragActive, setDragActive] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [importError, setImportError] = useState('');
  const [parsedBundle, setParsedBundle] = useState<unknown>(null);
  const [preview, setPreview] = useState<VaultPreviewResponse | null>(initialPreview);

  const [sections, setSections] = useState<Required<VaultRestoreSections>>(DEFAULT_SECTIONS);
  const [overwriteExisting, setOverwriteExisting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [restoreError, setRestoreError] = useState('');
  const [report, setReport] = useState<VaultRestoreReport | null>(initialReport);

  const formatApiError = (error: unknown, fallback: string): string => {
    if (error instanceof ApiError) {
      const code = String(error.payload?.code ?? error.code ?? '');
      if (code === 'integrity_mismatch') return t('vault.import.errorIntegrity');
      if (code === 'sensitive_data_rejected') return t('vault.import.errorSensitive');
      if (code === 'payload_too_large') return t('vault.import.errorTooLarge');
      return error.message || fallback;
    }
    return error instanceof Error && error.message ? error.message : fallback;
  };

  const handleExport = async () => {
    setExportBusy(true);
    setExportError('');
    setCopiedHash(false);
    try {
      const result = await api.exportVault();
      setLastExport(result);
      triggerVaultJsonDownload(result.bundle);
    } catch (error) {
      setExportError(formatApiError(error, t('vault.export.error')));
    } finally {
      setExportBusy(false);
    }
  };

  const handleCopySha256 = async () => {
    if (!lastExport?.bundle.sha256) return;
    try {
      await navigator.clipboard.writeText(lastExport.bundle.sha256);
      setCopiedHash(true);
      setTimeout(() => setCopiedHash(false), 1_600);
    } catch {
      /* clipboard may be unavailable in restricted contexts */
    }
  };

  const loadFile = async (file: File | undefined) => {
    if (!file) return;
    setImportError('');
    setRestoreError('');
    setPreview(null);
    setReport(null);
    setConfirmOpen(false);
    if (file.size > VAULT_MAX_BYTES) {
      setImportError(t('vault.import.errorTooLarge'));
      return;
    }
    const text = await file.text();
    setRawJson(text);
    setLoadedFileName(file.name);
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    void loadFile(event.target.files?.[0]);
    event.target.value = '';
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    void loadFile(event.dataTransfer.files?.[0]);
  };

  const handlePreview = async () => {
    setImportError('');
    setRestoreError('');
    setReport(null);
    setConfirmOpen(false);
    const parsed = parseVaultJsonInput(rawJson);
    if (!parsed.ok) {
      setPreview(null);
      setParsedBundle(null);
      setImportError(
        parsed.code === 'empty'
          ? t('vault.import.errorEmpty')
          : parsed.code === 'too_large'
            ? t('vault.import.errorTooLarge')
            : t('vault.import.errorJson'),
      );
      return;
    }
    setPreviewBusy(true);
    try {
      const result = await api.previewVaultRestore(parsed.value);
      setParsedBundle(parsed.value);
      setPreview(result);
    } catch (error) {
      setPreview(null);
      setParsedBundle(null);
      setImportError(formatApiError(error, t('vault.import.errorGeneric')));
    } finally {
      setPreviewBusy(false);
    }
  };

  const handleClear = () => {
    setRawJson('');
    setLoadedFileName('');
    setParsedBundle(null);
    setPreview(null);
    setReport(null);
    setImportError('');
    setRestoreError('');
    setConfirmOpen(false);
    setSections(DEFAULT_SECTIONS);
    setOverwriteExisting(false);
  };

  const handleConfirmRestore = async () => {
    const hasAny =
      sections.hosts || sections.usageSettings || sections.plugins || sections.workspaces;
    if (!parsedBundle || !hasAny) return;
    setRestoreBusy(true);
    setRestoreError('');
    try {
      const result = await api.restoreVault({
        bundle: parsedBundle,
        sections,
        overwriteExisting,
      });
      setReport(result);
      setConfirmOpen(false);
      onRestored?.();
    } catch (error) {
      setRestoreError(formatApiError(error, t('vault.restore.error')));
    } finally {
      setRestoreBusy(false);
    }
  };

  return (
    <section
      className="settings-section vault-backup-section"
      data-settings-section="vault-backup"
      data-testid="vault-backup-panel"
    >
      <div className="settings-section-head">
        <Archive size={13} aria-hidden="true" />
        <h3 className="settings-section-title">{t('vault.title')}</h3>
        <span className="settings-section-count">{t('vault.badge')}</span>
      </div>

      <div className="vault-security-banner" role="note" data-testid="vault-security-banner">
        <ShieldCheck size={16} aria-hidden="true" />
        <div className="vault-security-banner-body">
          <strong>{t('vault.securityBannerTitle')}</strong>
          <span>{t('vault.securityBannerBody')}</span>
        </div>
      </div>

      <div className="vault-card" data-testid="vault-export-card">
        <div className="vault-card-head">
          <h4>{t('vault.export.heading')}</h4>
          <button
            type="button"
            className="button button--small"
            disabled={exportBusy}
            onClick={() => void handleExport()}
            data-testid="vault-export-button"
          >
            {exportBusy ? <Spinner size={12} /> : <Download size={12} aria-hidden="true" />}
            {exportBusy ? t('vault.export.busy') : t('vault.export.action')}
          </button>
        </div>
        <p className="vault-card-desc">{t('vault.export.desc')}</p>
        <FieldError>{exportError}</FieldError>

        {lastExport ? (
          <div className="vault-export-summary" data-testid="vault-export-summary">
            <div className="vault-export-summary-head">
              <Check size={13} aria-hidden="true" />
              <span>{t('vault.export.success')}</span>
            </div>
            <div className="vault-fingerprint-row">
              <span className="vault-fingerprint-label">{t('vault.export.fingerprint')}</span>
              <code className="vault-fingerprint-code">{lastExport.bundle.sha256}</code>
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={() => void handleCopySha256()}
              >
                <Copy size={12} aria-hidden="true" />
                {copiedHash ? t('common.action.copied') : t('common.action.copy')}
              </button>
            </div>
            <div className="vault-export-meta">
              {t('vault.export.stats', {
                hosts: lastExport.counts.hosts,
                overrides: lastExport.counts.usageOverrides,
                aliases: lastExport.counts.modelAliases,
                plugins: lastExport.counts.plugins,
                workspaces: lastExport.counts.workspaces,
              })}
            </div>
          </div>
        ) : null}
      </div>

      <div className="vault-card" data-testid="vault-import-card">
        <div className="vault-card-head">
          <h4>{t('vault.import.heading')}</h4>
        </div>
        <p className="vault-card-desc">{t('vault.import.desc')}</p>

        <div
          className={`vault-dropzone${dragActive ? ' vault-dropzone--active' : ''}`}
          onDragOver={(event) => {
            event.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={handleDrop}
        >
          <span className="vault-dropzone-text">
            <FileJson size={14} aria-hidden="true" />
            <span>
              {loadedFileName
                ? t('vault.import.fileLoaded', { name: loadedFileName })
                : t('vault.import.dropHint')}
            </span>
          </span>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            className="vault-file-input"
            aria-label={t('vault.import.chooseFile')}
            onChange={handleFileChange}
          />
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={12} aria-hidden="true" />
            {t('vault.import.chooseFile')}
          </button>
        </div>

        <label className="vault-paste-label">
          <span>{t('vault.import.pasteLabel')}</span>
          <textarea
            className="vault-textarea"
            value={rawJson}
            placeholder={t('vault.import.pastePlaceholder')}
            aria-label={t('vault.import.pasteLabel')}
            onChange={(event) => {
              setRawJson(event.target.value);
              setLoadedFileName('');
              setPreview(null);
              setConfirmOpen(false);
            }}
          />
        </label>

        <div className="vault-actions-row">
          <button
            type="button"
            className="button button--small"
            disabled={previewBusy}
            onClick={() => void handlePreview()}
            data-testid="vault-preview-button"
          >
            {previewBusy ? <Spinner size={12} /> : <ShieldCheck size={12} aria-hidden="true" />}
            {previewBusy ? t('vault.import.previewBusy') : t('vault.import.previewAction')}
          </button>
          {rawJson || preview || report ? (
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={handleClear}
            >
              {t('vault.import.clear')}
            </button>
          ) : null}
        </div>
        <FieldError>{importError}</FieldError>

        <VaultPreviewSection
          preview={preview}
          report={report}
          sections={sections}
          overwriteExisting={overwriteExisting}
          confirmOpen={confirmOpen}
          restoreBusy={restoreBusy}
          restoreError={restoreError}
          onToggleSection={(key) => {
            setSections((prev) => ({ ...prev, [key]: !prev[key] }));
            setConfirmOpen(false);
          }}
          onSetOverwrite={(checked) => {
            setOverwriteExisting(checked);
            setConfirmOpen(false);
          }}
          onOpenConfirm={() => setConfirmOpen(true)}
          onCancelConfirm={() => setConfirmOpen(false)}
          onConfirmRestore={() => void handleConfirmRestore()}
        />
      </div>
    </section>
  );
}
