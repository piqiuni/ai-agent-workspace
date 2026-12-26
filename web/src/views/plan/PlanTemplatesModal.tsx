import { useState } from 'react';
import { FilePlus2, X } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';

export const PM_TEMPLATE_IDS = [
  'project', 'roadmap', 'task', 'okr', 'milestone', 'adr', 'review', 'artifact',
] as const;

const MINIMAL_IDS = new Set<string>(['project', 'roadmap', 'task']);

export interface PlanTemplatesModalProps {
  open: boolean;
  projectId: string;
  onClose: () => void;
  onApplied: () => void;
}

export function PlanTemplatesModal({ open, projectId, onClose, onApplied }: PlanTemplatesModalProps) {
  const { t } = useT();
  const [preset, setPreset] = useState<'minimal' | 'extended'>('minimal');
  const [selected, setSelected] = useState<string[]>([...MINIMAL_IDS]);
  const [preview, setPreview] = useState<{
    templates: string[];
    files: Array<{ template: string; path: string; action: string; code: string | null }>;
    previewDigest: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [resultMsg, setResultMsg] = useState('');

  if (!open) return null;

  const choosePreset = (next: 'minimal' | 'extended') => {
    setPreset(next);
    setSelected(next === 'minimal' ? [...MINIMAL_IDS] : [...PM_TEMPLATE_IDS]);
    setPreview(null);
    setError('');
    setResultMsg('');
  };

  const toggleId = (id: string) => {
    setSelected((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
    setPreview(null);
    setResultMsg('');
  };

  const runPreview = async () => {
    if (!projectId || selected.length === 0) return;
    setBusy(true);
    setError('');
    setResultMsg('');
    try {
      const res = await api.pmTemplatesPreview(projectId, { preset, templates: selected });
      setPreview(res);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t('pm.templates.error'));
    } finally {
      setBusy(false);
    }
  };

  const runConfirm = async () => {
    if (!projectId || !preview) return;
    setBusy(true);
    setError('');
    try {
      const res = await api.pmTemplatesConfirm(projectId, {
        preset,
        templates: preview.templates,
        previewDigest: preview.previewDigest,
      });
      const created = res.files.filter((f) => f.action === 'created').length;
      const skipped = res.files.filter((f) => f.action === 'skipped_exists').length;
      setResultMsg(t('pm.templates.applied', { created, skipped }));
      setPreview(null);
      onApplied();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t('pm.templates.error'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dialog-layer" role="presentation">
      <section
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('pm.templates.title')}
        data-testid="plan-templates-modal"
      >
        <header className="dialog-head">
          <div>
            <h2 className="dialog-title">{t('pm.templates.title')}</h2>
            <p className="canvas-note">{t('pm.templates.subtitle')}</p>
          </div>
          <button type="button" className="icon-button" aria-label={t('common.action.close')} onClick={onClose}>
            <X size={15} aria-hidden="true" />
          </button>
        </header>
        <div className="dialog-body">
          <div className="canvas-card__actions">
            <button
              type="button"
              className={`button button--small ${preset === 'minimal' ? 'button--accent' : 'button--ghost'}`}
              onClick={() => choosePreset('minimal')}
            >
              {t('pm.templates.presetMinimal')}
            </button>
            <button
              type="button"
              className={`button button--small ${preset === 'extended' ? 'button--accent' : 'button--ghost'}`}
              onClick={() => choosePreset('extended')}
            >
              {t('pm.templates.presetExtended')}
            </button>
          </div>
          <div className="nodes-scope-checks">
            {PM_TEMPLATE_IDS.map((id) => (
              <label className="nodes-scope-check" key={id}>
                <input
                  type="checkbox"
                  checked={selected.includes(id)}
                  onChange={() => toggleId(id)}
                />
                <span>{t(`pm.templates.item.${id}`)}</span>
              </label>
            ))}
          </div>
          {preview ? (
            <div className="canvas-list" data-testid="plan-templates-preview">
              {preview.files.map((file) => (
                <div className="canvas-row" key={file.path}>
                  <code className="canvas-code">{file.path}</code>
                  <span className={`canvas-chip${file.action === 'conflict' ? ' canvas-chip--warn' : file.action === 'would_create' ? ' canvas-chip--ok' : ''}`}>
                    {file.action}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
          {error ? <div className="field-error" role="alert">{error}</div> : null}
          {resultMsg ? <div className="wp11-banner wp11-banner--ok">{resultMsg}</div> : null}
        </div>
        <footer className="dialog-actions">
          <button type="button" className="button button--small button--ghost" onClick={onClose}>
            {t('common.action.close')}
          </button>
          <button
            type="button"
            className="button button--small"
            disabled={busy || !projectId || selected.length === 0}
            onClick={() => void runPreview()}
          >
            {busy ? <Spinner size={12} /> : <FilePlus2 size={12} aria-hidden="true" />}
            <span>{t('pm.templates.preview')}</span>
          </button>
          {preview && !preview.files.some((f) => f.action === 'conflict') ? (
            <button
              type="button"
              className="button button--small button--accent"
              disabled={busy}
              data-testid="plan-templates-confirm"
              onClick={() => void runConfirm()}
            >
              <span>{t('pm.templates.confirm')}</span>
            </button>
          ) : null}
        </footer>
      </section>
    </div>
  );
}
