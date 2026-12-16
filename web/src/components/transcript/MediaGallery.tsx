import { useState } from 'react';
import {
  FileText,
  Image as ImageIcon,
  Maximize2,
  Music,
  Video,
} from 'lucide-react';
import type { Item, MediaRef } from '../../lib/api';
import {
  asRecord,
  basename,
  formatBytes,
  readNumber,
  readString,
} from '../../lib/format';
import { useT } from '../../i18n/store';

export function collectMedia(item: Item): MediaRef[] {
  const source = [...(item.images ?? []), ...(item.videos ?? []), ...(item.media ?? [])];
  const raw = asRecord(item.raw);
  const rawMedia = raw?.media ?? raw?.images ?? raw?.videos;
  if (Array.isArray(rawMedia)) {
    for (const candidate of rawMedia) {
      const record = asRecord(candidate);
      if (!record) continue;
      const url = readString(record, 'url');
      if (!url) continue;
      const kindValue = readString(record, 'kind') ?? 'file';
      const kind: MediaRef['kind'] =
        kindValue === 'image' || kindValue === 'video' || kindValue === 'audio'
          ? kindValue
          : 'file';
      source.push({
        kind,
        url,
        path: readString(record, 'path') ?? undefined,
        mime: readString(record, 'mime') ?? undefined,
        name: readString(record, 'name') ?? undefined,
        bytes: readNumber(record, 'bytes') ?? undefined,
      });
    }
  }

  const seen = new Set<string>();
  return source.filter((media) => {
    if (!media.url || seen.has(media.url)) return false;
    seen.add(media.url);
    return true;
  });
}

export function MediaGallery({
  media,
  onOpen,
  eager = false,
}: {
  media: MediaRef[];
  onOpen?: (media: MediaRef) => void;
  eager?: boolean;
}) {
  const { t } = useT();
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  if (media.length === 0) return null;

  return (
    <div className="media-gallery media-gallery--compact" data-media-count={media.length}>
      {media.map((entry, index) => {
        const label = entry.name ?? entry.path ? basename(entry.name ?? entry.path ?? '') : '';
        const size = formatBytes(entry.bytes);
        const MediaIcon =
          entry.kind === 'image'
            ? ImageIcon
            : entry.kind === 'video'
              ? Video
              : entry.kind === 'audio'
                ? Music
                : FileText;
        const fallbackLabel =
          entry.kind === 'image'
            ? t('console.item.image')
            : entry.kind === 'video'
              ? t('console.item.video')
              : entry.kind === 'audio'
                ? t('console.item.audio')
                : t('console.artifact.file');
        const unavailable = entry.kind === 'image' && failed.has(entry.url);
        const content = (
          <>
            <span className={`media-card__visual media-card__visual--${entry.kind}`}>
              {entry.kind === 'image' && !unavailable ? (
                <img
                  className="media-image"
                  src={entry.url}
                  alt={label || t('console.item.attachedImage')}
                  loading={eager ? 'eager' : 'lazy'}
                  decoding="async"
                  onError={() =>
                    setFailed((current) => new Set(current).add(entry.url))
                  }
                />
              ) : entry.kind === 'video' ? (
                <video
                  className="media-video-preview"
                  muted
                  preload={eager ? 'metadata' : 'none'}
                  src={entry.url}
                  aria-hidden="true"
                />
              ) : (
                <span className="media-card__glyph">
                  <MediaIcon size={22} aria-hidden="true" />
                </span>
              )}
              {unavailable ? (
                <span className="media-missing">{t('console.item.imageUnavailable')}</span>
              ) : null}
            </span>
            <figcaption className="media-card__meta">
              <MediaIcon size={12} aria-hidden="true" />
              <span className="media-name">{label || fallbackLabel}</span>
              {size ? <span className="media-size">{size}</span> : null}
              <Maximize2 className="media-card__open" size={12} aria-hidden="true" />
            </figcaption>
          </>
        );
        return (
          <figure
            className={`media-card media-card--${entry.kind}`}
            key={`${entry.url}-${index}`}
            data-local-path={entry.path ?? undefined}
            data-media-url={entry.url}
            data-media-token={entry.media ?? undefined}
            data-media-kind={entry.kind}
            data-media-name={label || undefined}
          >
            {onOpen ? (
              <button
                type="button"
                className="media-card__target"
                aria-label={`${t('console.item.previewInPanel')}: ${label || fallbackLabel}`}
                title={t('console.item.previewInPanel')}
                onClick={() => onOpen(entry)}
              >
                {content}
              </button>
            ) : (
              <a
                className="media-card__target"
                href={entry.url}
                target="_blank"
                rel="noreferrer noopener"
                aria-label={`${t('console.item.fullView')}: ${label || fallbackLabel}`}
                title={t('console.item.fullView')}
              >
                {content}
              </a>
            )}
          </figure>
        );
      })}
    </div>
  );
}

export function MediaItem({
  item,
  onOpenMedia,
  eagerMedia,
}: {
  item: Item;
  onOpenMedia?: (media: MediaRef) => void;
  eagerMedia?: boolean;
}) {
  const { t } = useT();
  const media = collectMedia(item);
  return (
    <div className="item-row item-row--media">
      {item.text ? <div className="detail-meta">{item.text}</div> : null}
      {media.length > 0 ? (
        <MediaGallery media={media} onOpen={onOpenMedia} eager={eagerMedia} />
      ) : (
        <div className="detail-empty">{t('console.item.mediaUnavailable')}</div>
      )}
    </div>
  );
}
