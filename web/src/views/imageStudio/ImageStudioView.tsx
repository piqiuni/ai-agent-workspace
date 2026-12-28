import * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, RotateCcw, SlidersHorizontal, X } from 'lucide-react';
import { MediaLightbox } from '../../components/MediaLightbox';
import { useT, type Translator } from '../../i18n/store';
import './registerCatalogs';
import {
  api,
  ApiError,
  type ImageStudioCategorySummary,
  type ImageStudioItemPublic,
  type ImageStudioSafeModelEndpoint,
  type ImageStudioSettingsPublic,
} from '../../lib/api';
import { ImageStudioHistoryDetail } from './ImageStudioHistoryDetail';
import {
  buildGeneratePayload,
  DEFAULT_COMPOSER_DRAFT,
  draftFromHistoryItem,
  draftFromSettings,
  ImageStudioComposer,
  type ImageStudioComposerDraft,
} from './ImageStudioComposer';
import {
  ImageStudioGallery,
  toLightboxMediaRefs,
  type ImageStudioArchiveState,
} from './ImageStudioGallery';
import { ImageStudioSettingsDrawer } from './ImageStudioSettingsDrawer';
import { ImageStudioTemplateModal } from './ImageStudioTemplateModal';
import {
  applyTemplateToDraft,
  templateForCategory,
  templateForId,
  type ImageStudioTemplate,
} from './imageStudioTemplates';
import {
  applyCustomTemplateToDraft,
  createCustomImageTemplate,
  customTemplateInputFromDraft,
  customTemplateInputFromTemplate,
  loadCustomImageTemplates,
  saveCustomImageTemplates,
  updateCustomImageTemplate,
  type CustomImageStudioTemplate,
  type CustomImageStudioTemplateInput,
} from './imageStudioCustomTemplates';
import {
  IMAGE_STUDIO_BROWSER_ARCHIVE_MAX_BYTES,
  visibleImageStudioArchiveSelection,
} from './imageStudioArchivePolicy';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/76-image-studio.css')
    .then(() => import('../../styles/components/76b-image-studio-settings.css'))
    .then(() => import('../../styles/components/77-image-studio-gallery.css'))
    .then(() => import('../../styles/components/78-image-studio-responsive.css'));
}

const PAGE_SIZE = 24;
const ARCHIVE_TIMEOUT_MS = 60_000;
const EMPTY_ARCHIVE: ImageStudioArchiveState = {
  status: 'idle',
  loadedBytes: 0,
  totalBytes: 0,
  message: '',
};

function errorText(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function byteLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function archiveFailureMessage(cause: unknown, t: Translator['t']): string {
  if (cause instanceof ApiError) {
    const code = typeof cause.payload?.code === 'string' ? cause.payload.code : '';
    if (cause.status === 504 || code === 'timeout') return t('imageStudio.archive.errorTimeout');
    if (code === 'archive_empty') return t('imageStudio.archive.errorEmpty');
    if (code === 'archive_files_missing') {
      const missingCount = Number(cause.payload?.missingCount ?? 0);
      const requestedCount = Number(cause.payload?.requestedCount ?? 0);
      return t('imageStudio.archive.errorPartial', {
        missing: String(missingCount || 1),
        total: String(requestedCount || 1),
      });
    }
    if (cause.status === 413 || code === 'archive_too_large') {
      return t('imageStudio.archive.errorTooLarge');
    }
    return cause.message || t('imageStudio.archive.error');
  }
  if (cause instanceof DOMException && cause.name === 'AbortError') {
    return t('imageStudio.archive.errorTimeout');
  }
  return errorText(cause, t('imageStudio.archive.error'));
}

export function ImageStudioView() {
  const { t } = useT();
  const [settings, setSettings] = useState<ImageStudioSettingsPublic | null>(null);
  const [modelEndpoints, setModelEndpoints] = useState<ImageStudioSafeModelEndpoint[]>([]);
  const [detailItem, setDetailItem] = useState<ImageStudioItemPublic | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const [draft, setDraft] = useState<ImageStudioComposerDraft>(DEFAULT_COMPOSER_DRAFT);

  const [items, setItems] = useState<ImageStudioItemPublic[]>([]);
  const [total, setTotal] = useState(0);
  const [searchTotal, setSearchTotal] = useState(0);
  const [categories, setCategories] = useState<ImageStudioCategorySummary[]>([]);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [customTemplates, setCustomTemplates] = useState<CustomImageStudioTemplate[]>(() =>
    loadCustomImageTemplates(),
  );
  const [templateModal, setTemplateModal] = useState<{
    mode: 'create' | 'edit';
    editingId: string | null;
    initialValue: CustomImageStudioTemplateInput;
  } | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState('');
  const [notice, setNotice] = useState('');
  const [archive, setArchive] = useState<ImageStudioArchiveState>(EMPTY_ARCHIVE);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const loadSequence = useRef(0);
  const currentFilters = useRef({ search, categoryFilter });
  currentFilters.current = { search, categoryFilter };

  const changeFilters = (next: Partial<{ search: string; categoryFilter: string }>) => {
    const current = currentFilters.current;
    const filters = { ...current, ...next };
    if (filters.search === current.search && filters.categoryFilter === current.categoryFilter) return;
    currentFilters.current = filters;
    loadSequence.current += 1;
    setLoading(true);
    setLoadError('');
    setItems([]);
    setTotal(0);
    setSearchTotal(0);
    setCategories([]);
    setSelectedIds([]);
    setSearch(filters.search);
    setCategoryFilter(filters.categoryFilter);
  };

  const loadSettings = useCallback(async () => {
    setSettingsError('');
    try {
      const res = await api.imageStudioSettings();
      setSettings(res.settings);
      setModelEndpoints(res.modelEndpoints ?? []);
      setDraft((prev) =>
        prev.prompt.trim().length > 0 ? prev : draftFromSettings(res.settings),
      );
    } catch (cause) {
      setSettingsError(errorText(cause, t('imageStudio.settings.errorLoad')));
    }
  }, [t]);

  const loadItems = useCallback(
    async (
      offset = 0,
      query = search,
      category = categoryFilter,
      append = false,
      selectAfterLoad: readonly string[] = [],
    ) => {
      const sequence = ++loadSequence.current;
      setLoading(true);
      setLoadError('');
      if (!append) {
        setItems([]);
        setTotal(0);
        setSearchTotal(0);
        setCategories([]);
        setSelectedIds([]);
      }
      try {
        const res = await api.listGeneratedImages({
          limit: PAGE_SIZE,
          offset,
          search: query,
          category,
        });
        if (sequence !== loadSequence.current) return;
        setItems((prev) => (append ? [...prev, ...res.items] : res.items));
        setTotal(res.total);
        setSearchTotal(res.searchTotal);
        setCategories(res.categories ?? []);
        if (!append && selectAfterLoad.length > 0) {
          const wanted = new Set(selectAfterLoad);
          setSelectedIds(res.items.filter((item) => wanted.has(item.id)).map((item) => item.id));
        }
      } catch (cause) {
        if (sequence !== loadSequence.current) return;
        setLoadError(errorText(cause, t('imageStudio.gallery.errorLoad')));
      } finally {
        if (sequence === loadSequence.current) setLoading(false);
      }
    },
    [categoryFilter, search, t],
  );
  const loadItemsRef = useRef(loadItems);
  loadItemsRef.current = loadItems;

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadItems(0, search, categoryFilter, false);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [search, categoryFilter, loadItems]);

  useEffect(() => {
    setSelectedIds([]);
  }, [search, categoryFilter]);

  const selectedTemplate = useMemo<ImageStudioTemplate | CustomImageStudioTemplate | null>(() => {
    if (!selectedTemplateId) return null;
    return (
      templateForId(selectedTemplateId) ??
      customTemplates.find((tpl) => tpl.id === selectedTemplateId) ??
      null
    );
  }, [selectedTemplateId, customTemplates]);

  const handleSelectTemplate = (template: ImageStudioTemplate) => {
    setDraft((prev) => applyTemplateToDraft(prev, template, t));
    setSelectedTemplateId(template.id);
    changeFilters({ categoryFilter: template.category });
    setGenerateError('');
    setNotice(t('imageStudio.templates.applied', { title: t(template.titleKey) }));
  };

  const handleSelectCustomTemplate = (template: CustomImageStudioTemplate) => {
    setDraft((prev) => applyCustomTemplateToDraft(prev, template));
    setSelectedTemplateId(template.id);
    if (template.category) {
      changeFilters({ categoryFilter: template.category });
    }
    setGenerateError('');
    setNotice(t('imageStudio.templates.applied', { title: template.name }));
  };

  const handleOpenCreateTemplate = () => {
    setTemplateModal({
      mode: 'create',
      editingId: null,
      initialValue: {
        name: '',
        description: '',
        category: '',
        prompt: '',
        negativePrompt: '',
        quality: '',
        style: '',
        includeAspectRatio: false,
        aspectRatio: draft.aspectRatio,
        size: draft.size,
      },
    });
  };

  const handleSaveCurrentAsTemplate = () => {
    setTemplateModal({
      mode: 'create',
      editingId: null,
      initialValue: customTemplateInputFromDraft(draft),
    });
  };

  const handleOpenEditCustomTemplate = (template: CustomImageStudioTemplate) => {
    setTemplateModal({
      mode: 'edit',
      editingId: template.id,
      initialValue: customTemplateInputFromTemplate(template, draft.aspectRatio, draft.size),
    });
  };

  const handleSaveTemplateModal = (input: CustomImageStudioTemplateInput) => {
    if (!templateModal) return;
    if (templateModal.mode === 'edit' && templateModal.editingId) {
      const existing = customTemplates.find((entry) => entry.id === templateModal.editingId);
      if (existing) {
        const updated = updateCustomImageTemplate(existing, input);
        const next = customTemplates.map((entry) =>
          entry.id === updated.id ? updated : entry,
        );
        saveCustomImageTemplates(next);
        setCustomTemplates(next);
        setNotice(t('imageStudio.templates.customUpdated', { title: updated.name }));
      }
    } else {
      const created = createCustomImageTemplate(input);
      const next = [created, ...customTemplates];
      saveCustomImageTemplates(next);
      setCustomTemplates(next);
      setNotice(t('imageStudio.templates.customCreated', { title: created.name }));
    }
    setTemplateModal(null);
  };

  const handleDeleteCustomTemplate = (template: CustomImageStudioTemplate) => {
    const confirmMessage = t('imageStudio.templates.deleteConfirm', { title: template.name });
    if (typeof window !== 'undefined' && !window.confirm(confirmMessage)) {
      return;
    }
    const next = customTemplates.filter((entry) => entry.id !== template.id);
    saveCustomImageTemplates(next);
    setCustomTemplates(next);
    if (selectedTemplateId === template.id) {
      setSelectedTemplateId(null);
    }
    setNotice(t('imageStudio.templates.customDeleted', { title: template.name }));
  };

  const handleCategoryChange = (category: string) => {
    changeFilters({ categoryFilter: category });
    setSelectedTemplateId((current) => {
      if (!current) return null;
      const applied =
        templateForId(current) ?? customTemplates.find((tpl) => tpl.id === current) ?? null;
      return applied?.category === category ? current : null;
    });
  };

  const handleClearTemplate = () => {
    setSelectedTemplateId(null);
    changeFilters({ categoryFilter: '' });
  };

  const handleClearFilters = () => {
    changeFilters({ search: '', categoryFilter: '' });
    setSelectedTemplateId(null);
  };

  const handleGenerate = async () => {
    setGenerateError('');
    setNotice('');
    setArchive(EMPTY_ARCHIVE);
    const built = buildGeneratePayload(draft);
    if (!built.ok) {
      setGenerateError(t(built.errorKey));
      return;
    }

    setGenerating(true);
    try {
      const res = await api.generateImages(built.payload);
      const generatedIds = res.items.length > 1 ? res.items.map((item) => item.id) : [];
      if (res.items.length > 1) {
        const batch = res.items[0]?.batchId;
        if (batch && batch === res.items[1]?.batchId) {
          setNotice(t('imageStudio.gallery.generatedBatch', { count: String(res.items.length) }));
        }
      } else {
        setNotice(t('imageStudio.gallery.generated', { count: String(res.items.length) }));
      }
      const latest = currentFilters.current;
      await loadItemsRef.current(
        0,
        latest.search,
        latest.categoryFilter,
        false,
        generatedIds,
      );
    } catch (cause) {
      setGenerateError(errorText(cause, t('imageStudio.error.generate')));
    } finally {
      setGenerating(false);
    }
  };

  const handleCopyPrompt = async (item: ImageStudioItemPublic) => {
    setGenerateError('');
    try {
      await navigator.clipboard.writeText(item.prompt);
      setNotice(t('imageStudio.gallery.promptCopied'));
    } catch {
      setNotice('');
      setGenerateError(t('imageStudio.gallery.errorCopy'));
    }
  };

  const handleReuseParams = (item: ImageStudioItemPublic) => {
    setDraft(draftFromHistoryItem(item));
    setSelectedTemplateId(templateForCategory(item.params.category)?.id ?? null);
    setGenerateError('');
    setNotice(t('imageStudio.gallery.paramsReused'));
  };

  const handleDelete = async (item: ImageStudioItemPublic) => {
    const confirmMessage = t('imageStudio.gallery.deleteConfirm');
    if (typeof window !== 'undefined' && !window.confirm(confirmMessage)) {
      return;
    }
    setGenerateError('');
    try {
      await api.deleteGeneratedImage(item.id);
      setItems((prev) => prev.filter((entry) => entry.id !== item.id));
      setTotal((prev) => Math.max(0, prev - 1));
      setSearchTotal((prev) => Math.max(0, prev - 1));
      setSelectedIds((prev) => prev.filter((id) => id !== item.id));
      setCategories((prev) =>
        prev
          .map((entry) =>
            entry.category === item.params.category
              ? { ...entry, count: Math.max(0, entry.count - 1) }
              : entry,
          )
          .filter((entry) => entry.count > 0),
      );
      setNotice(t('imageStudio.gallery.deleted'));
    } catch (cause) {
      setNotice('');
      setGenerateError(errorText(cause, t('imageStudio.gallery.errorDelete')));
    }
  };

  const toggleSelection = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((entry) => entry !== id) : [...prev, id],
    );
  };

  const selectAllVisible = () => {
    const visibleIds = items.map((item) => item.id);
    setSelectedIds((prev) =>
      visibleIds.length > 0 && visibleIds.every((id) => prev.includes(id))
        ? prev.filter((id) => !visibleIds.includes(id))
        : Array.from(new Set([...prev, ...visibleIds])),
    );
  };

  const toggleBatch = (itemIds: readonly string[]) => {
    setSelectedIds((prev) => {
      const allSelected = itemIds.length > 0 && itemIds.every((id) => prev.includes(id));
      if (allSelected) return prev.filter((id) => !itemIds.includes(id));
      return Array.from(new Set([...prev, ...itemIds]));
    });
  };

  const handleDownloadSelected = async () => {
    if (archive.status === 'preparing' || archive.status === 'downloading') return;
    const selection = visibleImageStudioArchiveSelection(items, selectedIds);
    const ids = selection.ids;
    if (ids.length === 0) {
      setArchive({
        status: 'error',
        loadedBytes: 0,
        totalBytes: 0,
        message: t('imageStudio.archive.errorEmpty'),
      });
      return;
    }
    if (selection.exceedsBrowserLimit) {
      setArchive({
        status: 'error',
        loadedBytes: 0,
        totalBytes: 0,
        message: t('imageStudio.archive.errorClientTooLarge', {
          limit: `${IMAGE_STUDIO_BROWSER_ARCHIVE_MAX_BYTES / (1024 * 1024)} MiB`,
        }),
      });
      return;
    }

    setNotice('');
    setArchive({
      status: 'preparing',
      loadedBytes: 0,
      totalBytes: 0,
      message: t('imageStudio.archive.preparing', { count: String(ids.length) }),
    });
    try {
      const download = await api.downloadGeneratedImagesArchive(ids, {
        timeoutMs: ARCHIVE_TIMEOUT_MS,
        onProgress: (loadedBytes, totalBytes) => {
          setArchive({
            status: 'downloading',
            loadedBytes,
            totalBytes,
            message:
              totalBytes > 0
                ? t('imageStudio.archive.progress', {
                    loaded: byteLabel(loadedBytes),
                    total: byteLabel(totalBytes),
                    percent: String(Math.min(100, Math.round((loadedBytes / totalBytes) * 100))),
                  })
                : t('imageStudio.archive.downloading', { count: String(ids.length) }),
          });
        },
      });
      const url = URL.createObjectURL(download.blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = download.filename;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      const message = t('imageStudio.archive.success', {
        count: String(ids.length),
        filename: download.filename,
      });
      setArchive({
        status: 'success',
        loadedBytes: download.bytes,
        totalBytes: download.bytes,
        message,
      });
      setNotice(message);
    } catch (cause) {
      const message = archiveFailureMessage(cause, t);
      setArchive({
        status: 'error',
        loadedBytes: 0,
        totalBytes: 0,
        message,
      });
    }
  };

  const lightboxMedia = useMemo(() => toLightboxMediaRefs(items), [items]);
  const activeModel =
    settings?.providers[settings.activeProvider]?.model ?? draft.model ?? 'gpt-image-1';

  return (
    <div className="image-studio" data-view="image-studio">
      <header className="image-studio-head">
        <div className="image-studio-heading">
          <div className="image-studio-title-row">
            <h2 className="image-studio-title">{t('imageStudio.title')}</h2>
            <span className="image-studio-model-pill">{activeModel}</span>
          </div>
          <p className="image-studio-subtitle">{t('imageStudio.subtitle')}</p>
        </div>
        <button
          type="button"
          className="button button--ghost button--small"
          data-image-studio-open-settings="true"
          onClick={() => setSettingsOpen(true)}
        >
          <SlidersHorizontal size={14} aria-hidden="true" />
          <span>{t('imageStudio.settings.open')}</span>
        </button>
      </header>

      {settingsError ? (
        <div className="image-studio-error image-studio-banner image-studio-error--action" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{settingsError}</span>
          <button
            type="button"
            className="button button--ghost button--small"
            onClick={() => void loadSettings()}
          >
            <RotateCcw size={12} aria-hidden="true" />
            <span>{t('imageStudio.settings.retry')}</span>
          </button>
        </div>
      ) : null}

      {notice ? (
        <div className="image-studio-notice image-studio-banner" role="status" aria-live="polite">
          <span>{notice}</span>
          <button
            type="button"
            className="icon-button"
            aria-label={t('imageStudio.noticeDismiss')}
            title={t('imageStudio.noticeDismiss')}
            onClick={() => setNotice('')}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      ) : null}

      <div className="image-studio-body">
        <ImageStudioComposer
          draft={draft}
          settings={settings}
          generating={generating}
          error={generateError}
          template={selectedTemplate}
          onChange={setDraft}
          onGenerate={() => void handleGenerate()}
          onRetryGenerate={() => void handleGenerate()}
          onClearTemplate={handleClearTemplate}
          onSaveAsTemplate={handleSaveCurrentAsTemplate}
          onOpenSettings={() => setSettingsOpen(true)}
        />

        <ImageStudioGallery
          items={items}
          total={total}
          searchTotal={searchTotal}
          loading={loading}
          loadError={loadError}
          search={search}
          categoryFilter={categoryFilter}
          categories={categories}
          selectedIds={selectedIds}
          selectedTemplateId={selectedTemplateId}
          customTemplates={customTemplates}
          archive={archive}
          onSearchChange={(value) => changeFilters({ search: value })}
          onCategoryChange={handleCategoryChange}
          onSelectTemplate={handleSelectTemplate}
          onSelectCustomTemplate={handleSelectCustomTemplate}
          onCreateTemplate={handleOpenCreateTemplate}
          onEditCustomTemplate={handleOpenEditCustomTemplate}
          onDeleteCustomTemplate={handleDeleteCustomTemplate}
          onRefresh={() => void loadItems(0, search, categoryFilter, false)}
          onLoadMore={() => void loadItems(items.length, search, categoryFilter, true)}
          onPreview={(idx) => setLightboxIndex(idx)}
          onOpenDetail={(item) => setDetailItem(item)}
          onCopyPrompt={(item) => void handleCopyPrompt(item)}
          onReuseParams={handleReuseParams}
          onDelete={(item) => void handleDelete(item)}
          onToggleSelect={toggleSelection}
          onSelectAll={selectAllVisible}
          onToggleBatch={toggleBatch}
          onClearSelection={() => setSelectedIds([])}
          onDownloadSelected={() => void handleDownloadSelected()}
          onClearFilters={handleClearFilters}
        />
      </div>

      <ImageStudioSettingsDrawer
        open={settingsOpen}
        settings={settings}
        modelEndpoints={modelEndpoints}
        onClose={() => setSettingsOpen(false)}
        onSaved={(next) => {
          setSettings(next);
          setSettingsError('');
          setDraft((prev) => ({
            ...prev,
            provider: next.activeProvider,
            model: next.providers[next.activeProvider].model,
          }));
        }}
      />

      {templateModal ? (
        <ImageStudioTemplateModal
          open={true}
          mode={templateModal.mode}
          initialValue={templateModal.initialValue}
          onClose={() => setTemplateModal(null)}
          onSave={handleSaveTemplateModal}
        />
      ) : null}

      {lightboxIndex !== null ? (
        <MediaLightbox
          media={lightboxMedia}
          initialIndex={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      ) : null}

      <ImageStudioHistoryDetail
        item={detailItem}
        onClose={() => setDetailItem(null)}
        onReuseParams={handleReuseParams}
        onCopyPrompt={(item) => void handleCopyPrompt(item)}
      />
    </div>
  );
}
