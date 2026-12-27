import * as React from 'react';
import { useEffect, useMemo, useRef } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Copy,
  Download,
  ImageIcon,
  Info,
  Layers,
  Maximize2,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { formatRelative } from '../../lib/format';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import './registerCatalogs';
import type {
  ImageStudioCategorySummary,
  ImageStudioItemPublic,
  MediaRef,
} from '../../lib/api';
import {
  groupStudioItemsByBatch,
  imageResolutionLabel,
  IMAGE_STUDIO_TEMPLATES,
  type ImageStudioTemplate,
} from './imageStudioTemplates';
import type { CustomImageStudioTemplate } from './imageStudioCustomTemplates';
import { categoryDisplayName, ImageStudioTemplates } from './ImageStudioTemplateGrid';

export function toLightboxMediaRefs(items: readonly ImageStudioItemPublic[]): MediaRef[] {
  return items.map((item) => ({
    kind: 'image',
    url: item.url,
    name: item.filename,
    mime: item.mime,
  }));
}

export type ImageStudioArchiveStatus =
  | 'idle'
  | 'preparing'
  | 'downloading'
  | 'success'
  | 'error';

export interface ImageStudioArchiveState {
  status: ImageStudioArchiveStatus;
  loadedBytes: number;
  totalBytes: number;
  message: string;
}

export interface ImageStudioGalleryProps {
  items: readonly ImageStudioItemPublic[];
  total: number;
  searchTotal: number;
  loading: boolean;
  loadError: string;
  search: string;
  categoryFilter: string;
  categories: readonly ImageStudioCategorySummary[];
  selectedIds: readonly string[];
  selectedTemplateId: string | null;
  customTemplates?: readonly CustomImageStudioTemplate[];
  archive: ImageStudioArchiveState;
  onSearchChange: (value: string) => void;
  onCategoryChange: (category: string) => void;
  onSelectTemplate: (template: ImageStudioTemplate) => void;
  onSelectCustomTemplate?: (template: CustomImageStudioTemplate) => void;
  onCreateTemplate?: () => void;
  onEditCustomTemplate?: (template: CustomImageStudioTemplate) => void;
  onDeleteCustomTemplate?: (template: CustomImageStudioTemplate) => void;
  onRefresh: () => void;
  onLoadMore: () => void;
  onPreview: (index: number) => void;
  onOpenDetail?: (item: ImageStudioItemPublic) => void;
  onCopyPrompt: (item: ImageStudioItemPublic) => void;
  onReuseParams: (item: ImageStudioItemPublic) => void;
  onDelete: (item: ImageStudioItemPublic) => void;
  onToggleSelect: (id: string) => void;
  onSelectAll: () => void;
  onToggleBatch: (itemIds: readonly string[]) => void;
  onClearSelection: () => void;
  onDownloadSelected: () => void;
  onClearFilters: () => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function SelectAllCheckbox({
  checked,
  indeterminate,
  onChange,
  label,
}: {
  checked: boolean;
  indeterminate: boolean;
  onChange: () => void;
  label: string;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <label className="image-studio-select-all">
      <input
        ref={ref}
        type="checkbox"
        checked={checked}
        aria-label={label}
        onChange={onChange}
      />
      <span>{label}</span>
    </label>
  );
}

function ArchiveBanner({
  archive,
  onRetry,
}: {
  archive: ImageStudioArchiveState;
  onRetry: () => void;
}) {
  const { t } = useT();
  if (archive.status === 'idle') return null;
  const busy = archive.status === 'preparing' || archive.status === 'downloading';
  const failed = archive.status === 'error';
  const succeeded = archive.status === 'success';
  const percent =
    archive.totalBytes > 0
      ? Math.min(100, Math.round((archive.loadedBytes / archive.totalBytes) * 100))
      : null;

  return (
    <div
      className={`image-studio-archive image-studio-archive--${archive.status}`}
      role={failed ? 'alert' : 'status'}
      aria-live="polite"
      data-image-studio-archive-state={archive.status}
    >
      <span className="image-studio-archive-icon" aria-hidden="true">
        {failed ? (
          <AlertTriangle size={15} />
        ) : succeeded ? (
          <CheckCircle2 size={15} />
        ) : (
          <Archive size={15} />
        )}
      </span>
      <div className="image-studio-archive-copy">
        <strong>
          {failed
            ? t('imageStudio.archive.failedTitle')
            : succeeded
              ? t('imageStudio.archive.successTitle')
              : t('imageStudio.archive.progressTitle')}
        </strong>
        <span>{archive.message}</span>
        {busy ? (
          <progress
            max={100}
            value={percent ?? undefined}
            aria-label={t('imageStudio.archive.progressLabel')}
          />
        ) : null}
      </div>
      {failed ? (
        <button
          type="button"
          className="button button--ghost button--small"
          onClick={onRetry}
        >
          <RotateCcw size={12} aria-hidden="true" />
          <span>{t('imageStudio.archive.retry')}</span>
        </button>
      ) : null}
    </div>
  );
}

export function ImageStudioGallery({
  items,
  total,
  searchTotal,
  loading,
  loadError,
  search,
  categoryFilter,
  categories,
  selectedIds,
  selectedTemplateId,
  customTemplates = [],
  archive,
  onSearchChange,
  onCategoryChange,
  onSelectTemplate,
  onSelectCustomTemplate,
  onCreateTemplate,
  onEditCustomTemplate,
  onDeleteCustomTemplate,
  onRefresh,
  onLoadMore,
  onPreview,
  onOpenDetail,
  onCopyPrompt,
  onReuseParams,
  onDelete,
  onToggleSelect,
  onSelectAll,
  onToggleBatch,
  onClearSelection,
  onDownloadSelected,
  onClearFilters,
}: ImageStudioGalleryProps) {
  const { t } = useT();
  const hasMore = items.length < total;
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedVisible = items.filter((item) => selectedSet.has(item.id)).length;
  const allSelected = items.length > 0 && selectedVisible === items.length;
  const archiveBusy = archive.status === 'preparing' || archive.status === 'downloading';
  const batchGroups = useMemo(
    () => groupStudioItemsByBatch(items).filter((group) => group.multi),
    [items],
  );
  const filtersActive = search.trim().length > 0 || categoryFilter.length > 0;
  const downloadDisabled = selectedVisible === 0 || archiveBusy;
  const downloadReason =
    selectedVisible === 0
      ? t('imageStudio.archive.selectReason')
      : archiveBusy
        ? t('imageStudio.archive.busyReason')
        : '';

  return (
    <section className="image-studio-gallery" aria-labelledby="image-studio-gallery-heading">
      <div className="image-studio-gallery-head">
        <div className="image-studio-gallery-title">
          <div>
            <h3 id="image-studio-gallery-heading">{t('imageStudio.gallery.heading')}</h3>
            <p>{t('imageStudio.gallery.subtitle')}</p>
          </div>
          <span className="image-studio-count" aria-live="polite">
            {t('imageStudio.gallery.count', { count: String(total) })}
          </span>
        </div>

        <div className="image-studio-gallery-tools">
          <div className="image-studio-search">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label={t('imageStudio.gallery.searchLabel')}
              placeholder={t('imageStudio.gallery.searchPlaceholder')}
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
            />
            {search ? (
              <button
                type="button"
                className="image-studio-search-clear"
                aria-label={t('imageStudio.gallery.clearSearch')}
                title={t('imageStudio.gallery.clearSearch')}
                onClick={() => onSearchChange('')}
              >
                <X size={12} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          <button
            type="button"
            className="button button--ghost button--small image-studio-refresh"
            disabled={loading}
            onClick={onRefresh}
          >
            {loading ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
            <span>{t('imageStudio.gallery.refresh')}</span>
          </button>
        </div>
      </div>

      <details
        className="image-studio-templates-details"
        open={items.length === 0}
        data-image-studio-templates-details="true"
      >
        <summary className="image-studio-templates-summary">
          {t('imageStudio.templates.collapseSummary')}
        </summary>
        <ImageStudioTemplates
          categories={categories}
          items={items}
          searchTotal={searchTotal}
          activeCategory={categoryFilter}
          selectedTemplateId={selectedTemplateId}
          customTemplates={customTemplates}
          onSelectTemplate={onSelectTemplate}
          onSelectCustomTemplate={onSelectCustomTemplate}
          onCreateTemplate={onCreateTemplate}
          onEditCustomTemplate={onEditCustomTemplate}
          onDeleteCustomTemplate={onDeleteCustomTemplate}
          onCategoryChange={onCategoryChange}
        />
      </details>

      {loadError ? (
        <div className="image-studio-error image-studio-error--action" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{loadError}</span>
          <button
            type="button"
            className="button button--ghost button--small"
            onClick={onRefresh}
          >
            <RotateCcw size={12} aria-hidden="true" />
            <span>{t('imageStudio.gallery.retry')}</span>
          </button>
        </div>
      ) : null}

      {items.length > 0 ? (
        <div className="image-studio-selection-bar" aria-label={t('imageStudio.gallery.selection')}>
          <div className="image-studio-selection-main">
            <SelectAllCheckbox
              checked={allSelected}
              indeterminate={selectedVisible > 0 && !allSelected}
              onChange={onSelectAll}
              label={t('imageStudio.gallery.selectAll')}
            />
            <span className="image-studio-selected-count">
              {t('imageStudio.gallery.selectedCount', { count: String(selectedVisible) })}
            </span>
            {selectedVisible > 0 ? (
              <button
                type="button"
                className="button button--ghost button--small"
                onClick={onClearSelection}
              >
                {t('imageStudio.gallery.clearSelection')}
              </button>
            ) : null}
          </div>
          <div className="image-studio-selection-actions">
            {downloadReason ? (
              <span id="image-studio-download-reason" className="image-studio-action-reason">
                {downloadReason}
              </span>
            ) : null}
            <button
              type="button"
              className="button button--accent button--small"
              disabled={downloadDisabled}
              aria-describedby={downloadReason ? 'image-studio-download-reason' : undefined}
              data-image-studio-download-selected="true"
              onClick={onDownloadSelected}
            >
              {archiveBusy ? <Spinner size={12} /> : <Archive size={13} aria-hidden="true" />}
              <span>
                {t('imageStudio.archive.downloadSelected', {
                  count: String(selectedVisible),
                })}
              </span>
            </button>
          </div>
        </div>
      ) : null}

      {batchGroups.length > 0 ? (
        <div className="image-studio-batches" aria-label={t('imageStudio.gallery.batches')}>
          <span className="image-studio-batches-label">
            <Layers size={13} aria-hidden="true" />
            <span>{t('imageStudio.gallery.batches')}</span>
          </span>
          <div className="image-studio-batch-list">
            {batchGroups.map((group) => {
              const groupSelected = group.items.every((item) => selectedSet.has(item.id));
              const resolution = imageResolutionLabel(group.items[0]!);
              return (
                <button
                  key={group.batchId}
                  type="button"
                  className="image-studio-batch-chip"
                  aria-pressed={groupSelected}
                  data-image-studio-batch-group={group.batchId}
                  onClick={() => onToggleBatch(group.items.map((item) => item.id))}
                >
                  <span className="image-studio-batch-count">
                    {t('imageStudio.gallery.batchCount', { count: String(group.items.length) })}
                  </span>
                  {resolution ? <span>{resolution}</span> : null}
                  <span className="image-studio-batch-prompt" title={group.items[0]!.prompt}>
                    {group.items[0]!.prompt}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      <ArchiveBanner archive={archive} onRetry={onDownloadSelected} />

      {loading && items.length === 0 ? (
        <div className="image-studio-empty" role="status" aria-live="polite">
          <Spinner size={20} />
          <h4>{t('imageStudio.gallery.loadingTitle')}</h4>
          <p>{t('imageStudio.gallery.loading')}</p>
        </div>
      ) : !loadError && items.length === 0 ? (
        <div className="image-studio-empty">
          <span className="image-studio-empty-icon" aria-hidden="true">
            <ImageIcon size={26} />
          </span>
          <h4>
            {filtersActive
              ? t('imageStudio.gallery.emptyFilteredTitle')
              : t('imageStudio.gallery.emptyTitle')}
          </h4>
          <p>
            {filtersActive
              ? t('imageStudio.gallery.emptyFilteredDesc')
              : t('imageStudio.gallery.emptyDesc')}
          </p>
          <button
            type="button"
            className={`button button--small ${filtersActive ? 'button--ghost' : 'button--accent'}`}
            onClick={
              filtersActive
                ? onClearFilters
                : () => onSelectTemplate(IMAGE_STUDIO_TEMPLATES[0]!)
            }
          >
            {filtersActive
              ? t('imageStudio.gallery.clearFilters')
              : t('imageStudio.gallery.useTemplate')}
          </button>
        </div>
      ) : items.length > 0 ? (
        <>
          <div className="image-studio-grid">
            {items.map((item, index) => {
              const selected = selectedSet.has(item.id);
              const resolution = imageResolutionLabel(item);
              const category = categoryDisplayName(item.params.category, t);
              return (
                <article
                  key={item.id}
                  className={`image-studio-card${selected ? ' image-studio-card--selected' : ''}`}
                  data-image-studio-item={item.id}
                  data-image-studio-batch={item.batchId}
                  data-image-studio-selected={selected ? 'true' : 'false'}
                  data-image-studio-resolution={
                    item.width && item.height ? `${item.width}x${item.height}` : ''
                  }
                  data-image-studio-category={item.params.category}
                >
                  <label
                    className="image-studio-select"
                    title={t('imageStudio.gallery.selectImage')}
                  >
                    <input
                      type="checkbox"
                      checked={selected}
                      aria-label={t('imageStudio.gallery.selectItem', {
                        prompt: item.prompt.slice(0, 48),
                      })}
                      onChange={() => onToggleSelect(item.id)}
                    />
                    <span aria-hidden="true" />
                  </label>
                  <button
                    type="button"
                    className="image-studio-thumb"
                    aria-label={t('imageStudio.gallery.preview')}
                    onClick={() => onPreview(index)}
                  >
                    <img src={item.url} alt={item.prompt} loading="lazy" />
                    <span className="image-studio-thumb-overlay" aria-hidden="true">
                      <Maximize2 size={17} />
                    </span>
                  </button>

                  <div className="image-studio-card-body">
                    <p className="image-studio-card-prompt" title={item.prompt}>
                      {item.prompt}
                    </p>
                    <div className="image-studio-card-tags">
                      <span title={t('imageStudio.gallery.categoryLabel')}>{category}</span>
                      <span title={t('imageStudio.gallery.resolutionLabel')}>
                        {resolution || t('imageStudio.gallery.unknownResolution')}
                      </span>
                    </div>
                    <div className="image-studio-card-submeta">
                      <span>{item.model}</span>
                      <span>
                        {formatBytes(item.bytes)} · {formatRelative(item.createdAt)}
                      </span>
                    </div>
                    <div className="image-studio-card-actions">
                      {onOpenDetail ? (
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={t('imageStudio.detail.open')}
                          title={t('imageStudio.detail.open')}
                          data-image-studio-open-detail={item.id}
                          onClick={() => onOpenDetail(item)}
                        >
                          <Info size={13} aria-hidden="true" />
                        </button>
                      ) : null}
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
              );
            })}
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
      ) : null}
    </section>
  );
}
