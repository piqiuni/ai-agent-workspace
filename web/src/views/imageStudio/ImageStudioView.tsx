import * as React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { MediaLightbox } from '../../components/MediaLightbox';
import { useT } from '../../i18n/store';
import './registerCatalogs';
import {
  api,
  ApiError,
  type ImageStudioItemPublic,
  type ImageStudioSettingsPublic,
} from '../../lib/api';
import {
  buildGeneratePayload,
  DEFAULT_COMPOSER_DRAFT,
  draftFromHistoryItem,
  draftFromSettings,
  ImageStudioComposer,
  type ImageStudioComposerDraft,
} from './ImageStudioComposer';
import { ImageStudioGallery, toLightboxMediaRefs } from './ImageStudioGallery';
import { ImageStudioSettingsDrawer } from './ImageStudioSettingsDrawer';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/76-image-studio.css');
}

const PAGE_SIZE = 24;

function errorText(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function ImageStudioView() {
  const { t } = useT();
  const [settings, setSettings] = useState<ImageStudioSettingsPublic | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draft, setDraft] = useState<ImageStudioComposerDraft>(DEFAULT_COMPOSER_DRAFT);

  const [items, setItems] = useState<ImageStudioItemPublic[]>([]);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

  const loadSettings = useCallback(async () => {
    try {
      const res = await api.imageStudioSettings();
      setSettings(res.settings);
      setDraft((prev) =>
        prev.prompt.trim().length > 0 ? prev : draftFromSettings(res.settings),
      );
    } catch {
      /* gallery can still render */
    }
  }, []);

  const loadItems = useCallback(
    async (offset = 0, query = search, append = false) => {
      setLoading(true);
      try {
        const res = await api.listGeneratedImages({
          limit: PAGE_SIZE,
          offset,
          search: query,
        });
        setItems((prev) => (append ? [...prev, ...res.items] : res.items));
        setTotal(res.total);
      } catch (cause) {
        setError(errorText(cause, t('imageStudio.gallery.errorLoad')));
      } finally {
        setLoading(false);
      }
    },
    [search, t],
  );

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadItems(0, search, false);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [search, loadItems]);

  const handleGenerate = async () => {
    setError('');
    setNotice('');
    const built = buildGeneratePayload(draft);
    if (!built.ok) {
      setError(t(built.errorKey));
      return;
    }

    setGenerating(true);
    try {
      const res = await api.generateImages(built.payload);
      setItems((prev) => [...res.items.reverse(), ...prev]);
      setTotal((prev) => prev + res.items.length);
    } catch (cause) {
      setError(errorText(cause, t('imageStudio.error.generate')));
    } finally {
      setGenerating(false);
    }
  };

  const handleCopyPrompt = async (item: ImageStudioItemPublic) => {
    setError('');
    try {
      await navigator.clipboard.writeText(item.prompt);
      setNotice(t('imageStudio.gallery.promptCopied'));
    } catch {
      setError(t('imageStudio.gallery.errorCopy'));
    }
  };

  const handleReuseParams = (item: ImageStudioItemPublic) => {
    setDraft(draftFromHistoryItem(item));
    setNotice(t('imageStudio.gallery.paramsReused'));
  };

  const handleDelete = async (item: ImageStudioItemPublic) => {
    if (typeof window !== 'undefined' && !window.confirm(t('imageStudio.gallery.deleteConfirm'))) {
      return;
    }
    setError('');
    try {
      await api.deleteGeneratedImage(item.id);
      setItems((prev) => prev.filter((entry) => entry.id !== item.id));
      setTotal((prev) => Math.max(0, prev - 1));
      setNotice(t('imageStudio.gallery.deleted'));
    } catch (cause) {
      setError(errorText(cause, t('imageStudio.gallery.errorDelete')));
    }
  };

  const lightboxMedia = useMemo(() => toLightboxMediaRefs(items), [items]);

  return (
    <div className="image-studio" data-view="image-studio">
      <header className="image-studio-head">
        <div>
          <h2 className="image-studio-title">{t('imageStudio.title')}</h2>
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

      {notice ? (
        <div className="image-studio-notice image-studio-banner" role="status">
          {notice}
        </div>
      ) : null}

      <div className="image-studio-body">
        <ImageStudioComposer
          draft={draft}
          settings={settings}
          generating={generating}
          error={error}
          onChange={setDraft}
          onGenerate={() => void handleGenerate()}
        />

        <ImageStudioGallery
          items={items}
          total={total}
          loading={loading}
          search={search}
          onSearchChange={setSearch}
          onRefresh={() => void loadItems(0, search, false)}
          onLoadMore={() => void loadItems(items.length, search, true)}
          onPreview={(idx) => setLightboxIndex(idx)}
          onCopyPrompt={(item) => void handleCopyPrompt(item)}
          onReuseParams={handleReuseParams}
          onDelete={(item) => void handleDelete(item)}
        />
      </div>

      <ImageStudioSettingsDrawer
        open={settingsOpen}
        settings={settings}
        onClose={() => setSettingsOpen(false)}
        onSaved={(next) => {
          setSettings(next);
          setDraft((prev) => ({
            ...prev,
            provider: next.activeProvider,
            model: next.providers[next.activeProvider].model,
          }));
        }}
      />

      {lightboxIndex !== null ? (
        <MediaLightbox
          media={lightboxMedia}
          initialIndex={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      ) : null}
    </div>
  );
}
