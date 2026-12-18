import * as React from 'react';
import {
  Copy,
  Download,
  ImageIcon,
  Maximize2,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
} from 'lucide-react';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import './registerCatalogs';
import type { ImageStudioItemPublic, MediaRef } from '../../lib/api';

export function toLightboxMediaRefs(items: readonly ImageStudioItemPublic[]): MediaRef[] {
  return items.map((item) => ({
    kind: 'image',
    url: item.url,
    name: item.filename,
    mime: item.mime,
  }));
}

export interface ImageStudioGalleryProps {
  items: readonly ImageStudioItemPublic[];
  total: number;
  loading: boolean;
  search: string;
  onSearchChange: (value: string) => void;
  onRefresh: () => void;
  onLoadMore: () => void;
  onPreview: (index: number) => void;
  onCopyPrompt: (item: ImageStudioItemPublic) => void;
  onReuseParams: (item: ImageStudioItemPublic) => void;
  onDelete: (item: ImageStudioItemPublic) => void;
}

export function ImageStudioGallery({
  items,
  total,
  loading,
  search,
  onSearchChange,
  onRefresh,
  onLoadMore,
  onPreview,
  onCopyPrompt,
  onReuseParams,
  onDelete,
}: ImageStudioGalleryProps) {
  const { t } = useT();
  const hasMore = items.length < total;

  return (
    <section className="image-studio-gallery">
      <div className="image-studio-gallery-head">
        <div className="image-studio-gallery-title">
          <h3>{t('imageStudio.gallery.heading')}</h3>
          <span className="image-studio-count">
            {t('imageStudio.gallery.count', { count: String(total) })}
          </span>
        </div>

        <div className="image-studio-gallery-tools">
          <div className="image-studio-search">
            <Search size={13} aria-hidden="true" />
            <input
              type="search"
              aria-label={t('imageStudio.gallery.searchLabel')}
              placeholder={t('imageStudio.gallery.searchPlaceholder')}
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="button button--ghost button--small"
            disabled={loading}
            onClick={onRefresh}
          >
            {loading ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
            <span>{t('imageStudio.gallery.refresh')}</span>
          </button>
        </div>
      </div>

      {loading && items.length === 0 ? (
        <div className="image-studio-empty">
          <Spinner size={18} />
          <p>{t('imageStudio.gallery.loading')}</p>
        </div>
      ) : items.length === 0 ? (
        <div className="image-studio-empty">
          <ImageIcon size={28} aria-hidden="true" />
          <h4>{t('imageStudio.gallery.emptyTitle')}</h4>
          <p>{t('imageStudio.gallery.emptyDesc')}</p>
        </div>
      ) : (
        <>
          <div className="image-studio-grid">
            {items.map((item, index) => (
              <article
                key={item.id}
                className="image-studio-card"
                data-image-studio-item={item.id}
              >
                <button
                  type="button"
                  className="image-studio-thumb"
                  aria-label={t('imageStudio.gallery.preview')}
                  onClick={() => onPreview(index)}
                >
                  <img src={item.url} alt={item.prompt} loading="lazy" />
                  <span className="image-studio-thumb-overlay" aria-hidden="true">
                    <Maximize2 size={16} />
                  </span>
                </button>

                <div className="image-studio-card-body">
                  <p className="image-studio-card-prompt" title={item.prompt}>
                    {item.prompt}
                  </p>
                  <div className="image-studio-card-meta">
                    <span>{item.model}</span>
                    <span>{item.params.size || item.params.aspectRatio}</span>
                  </div>
                  <div className="image-studio-card-actions">
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={t('imageStudio.gallery.reuseParams')}
                      title={t('imageStudio.gallery.reuseParams')}
                      onClick={() => onReuseParams(item)}
                    >
                      <RotateCcw size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={t('imageStudio.gallery.copyPrompt')}
                      title={t('imageStudio.gallery.copyPrompt')}
                      onClick={() => onCopyPrompt(item)}
                    >
                      <Copy size={13} aria-hidden="true" />
                    </button>
                    <a
                      className="icon-button"
                      href={item.downloadUrl}
                      download={item.filename}
                      aria-label={t('imageStudio.gallery.download')}
                      title={t('imageStudio.gallery.download')}
                    >
                      <Download size={13} aria-hidden="true" />
                    </a>
                    <button
                      type="button"
                      className="icon-button image-studio-delete-btn"
                      aria-label={t('imageStudio.gallery.delete')}
                      title={t('imageStudio.gallery.delete')}
                      onClick={() => onDelete(item)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>

          {hasMore ? (
            <div className="image-studio-more">
              <button
                type="button"
                className="button button--ghost button--small"
                disabled={loading}
                onClick={onLoadMore}
              >
                {loading ? <Spinner size={12} /> : null}
                <span>{t('imageStudio.gallery.loadMore')}</span>
              </button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
