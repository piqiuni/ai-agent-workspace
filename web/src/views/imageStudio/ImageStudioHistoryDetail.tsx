import { Copy, Download, RotateCcw, X } from 'lucide-react';
import type { ImageStudioItemPublic } from '../../lib/api';
import { formatBytes } from '../../lib/format';
import { useT } from '../../i18n/store';
import './registerCatalogs';

export interface ImageStudioHistoryDetailProps {
  item: ImageStudioItemPublic | null;
  onClose: () => void;
  onReuseParams: (item: ImageStudioItemPublic) => void;
  onCopyPrompt: (item: ImageStudioItemPublic) => void;
}

export function ImageStudioHistoryDetail({
  item,
  onClose,
  onReuseParams,
  onCopyPrompt,
}: ImageStudioHistoryDetailProps) {
  const { t } = useT();
  if (!item) return null;

  const createdLabel = new Date(item.createdAt).toLocaleString();
  const dimensions = item.width && item.height ? `${item.width}×${item.height}` : '—';
  const rows: Array<[string, string]> = [
    [t('imageStudio.detail.createdAt'), createdLabel],
    [t('imageStudio.detail.provider'), item.provider],
    [t('imageStudio.detail.model'), item.model],
    [t('imageStudio.detail.dimensions'), `${dimensions} · ${formatBytes(item.bytes)}`],
    [t('imageStudio.composer.size'), item.params.size || '—'],
    [t('imageStudio.composer.aspectRatio'), item.params.aspectRatio || '—'],
    [t('imageStudio.composer.quality'), item.params.quality || '—'],
    [t('imageStudio.composer.style'), item.params.style || '—'],
    [t('imageStudio.composer.seed'), item.params.seed !== null ? String(item.params.seed) : '—'],
    [t('imageStudio.composer.steps'), item.params.steps !== null ? String(item.params.steps) : '—'],
    [
      t('imageStudio.composer.guidance'),
      item.params.guidanceScale !== null ? String(item.params.guidanceScale) : '—',
    ],
    [
      t('imageStudio.detail.refCount'),
      String(item.params.referenceImageCount ?? 0),
    ],
  ];

  return (
    <div
      className="image-studio-drawer-layer"
      role="dialog"
      aria-modal="true"
      aria-label={t('imageStudio.detail.title')}
      data-image-studio-detail="true"
    >
      <button
        type="button"
        className="image-studio-drawer-backdrop"
        aria-label={t('imageStudio.settings.close')}
        onClick={onClose}
      />
      <aside className="image-studio-drawer">
        <header className="image-studio-drawer-head">
          <h3>{t('imageStudio.detail.title')}</h3>
          <button
            type="button"
            className="icon-button"
            aria-label={t('imageStudio.settings.close')}
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="image-studio-drawer-body">
          <img
            className="image-studio-detail-preview"
            src={item.url}
            alt={item.prompt}
          />
          <div className="image-studio-field">
            <span>{t('imageStudio.composer.prompt')}</span>
            <p className="image-studio-detail-text">{item.prompt}</p>
          </div>
          {item.negativePrompt ? (
            <div className="image-studio-field">
              <span>{t('imageStudio.composer.negativePrompt')}</span>
              <p className="image-studio-detail-text">{item.negativePrompt}</p>
            </div>
          ) : null}
          {item.revisedPrompt ? (
            <div className="image-studio-field">
              <span>{t('imageStudio.detail.revisedPrompt')}</span>
              <p className="image-studio-detail-text">{item.revisedPrompt}</p>
            </div>
          ) : null}

          <dl className="image-studio-detail-grid">
            {rows.map(([label, value]) => (
              <div key={label} className="image-studio-detail-row">
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>

          <div className="image-studio-drawer-actions">
            <button
              type="button"
              className="button button--accent button--small"
              onClick={() => {
                onReuseParams(item);
                onClose();
              }}
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>{t('imageStudio.gallery.reuseParams')}</span>
            </button>
            <button
              type="button"
              className="button button--ghost button--small"
              onClick={() => onCopyPrompt(item)}
            >
              <Copy size={12} aria-hidden="true" />
              <span>{t('imageStudio.gallery.copyPrompt')}</span>
            </button>
            <a
              className="button button--ghost button--small"
              href={item.downloadUrl}
              download={item.filename}
            >
              <Download size={12} aria-hidden="true" />
              <span>{t('imageStudio.gallery.download')}</span>
            </a>
          </div>
        </div>
      </aside>
    </div>
  );
}
