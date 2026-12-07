import { useState } from 'react';
import {
  Download,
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
    <div className="media-gallery">
      {media.map((entry, index) => {
        const label = entry.name ?? entry.path ? basename(entry.name ?? entry.path ?? '') : '';
        const size = formatBytes(entry.bytes);
        if (entry.kind === 'image') {
          const unavailable = failed.has(entry.url);
          return (
            <figure
              className="media-card"
              key={`${entry.url}-${index}`}
              data-local-path={entry.path ?? undefined}
              data-media-url={entry.url}
              data-media-token={entry.media ?? undefined}
              data-media-kind={entry.kind}
              data-media-name={label || undefined}
            >
              {unavailable ? (
                <div className="media-missing">{t('console.item.imageUnavailable')}</div>
              ) : onOpen ? (
                <button
                  type="button"
                  className="media-image-link"
                  title={label || t('console.item.previewImage')}
                  onClick={() => onOpen(entry)}
                >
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
                </button>
              ) : (
                <a
                  className="media-image-link"
                  href={entry.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  title={label || t('console.item.openImage')}
                >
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
                </a>
              )}
              <figcaption>
                <ImageIcon size={12} aria-hidden="true" />
                <span className="media-name">{label || t('console.item.image')}</span>
                {size ? <span className="media-size">{size}</span> : null}
                {onOpen ? (
                  <button
                    type="button"
                    className="media-open"
                    aria-label={t('console.item.previewInPanel')}
                    title={t('console.item.previewInPanel')}
                    onClick={() => onOpen(entry)}
                  >
                    <Maximize2 size={12} aria-hidden="true" />
                    <span>{t('console.item.preview')}</span>
                  </button>
                ) : (
                  <a
                    className="media-open"
                    href={entry.url}
                    target="_blank"
                    rel="noreferrer noopener"
                    aria-label={t('console.item.fullView')}
                    title={t('console.item.fullView')}
                  >
                    <Maximize2 size={12} aria-hidden="true" />
                    <span>{t('console.item.fullView')}</span>
                  </a>
                )}
              </figcaption>
            </figure>
          );
        }
        if (entry.kind === 'video') {
          return (
            <figure
              className="media-card"
              key={`${entry.url}-${index}`}
              data-local-path={entry.path ?? undefined}
              data-media-url={entry.url}
              data-media-token={entry.media ?? undefined}
              data-media-kind={entry.kind}
              data-media-name={label || undefined}
            >
              <div className="media-frame media-frame--video">
                <video
                  controls
                  preload={eager ? 'metadata' : 'none'}
                  src={entry.url}
                />
              </div>
              <figcaption>
                <Video size={12} aria-hidden="true" />
                <span className="media-name">{label || t('console.item.video')}</span>
                {size ? <span className="media-size">{size}</span> : null}
                {onOpen ? (
                  <button
                    type="button"
                    className="media-open"
                    aria-label={t('console.item.previewInPanel')}
                    title={t('console.item.previewInPanel')}
                    onClick={() => onOpen(entry)}
                  >
                    <Maximize2 size={12} aria-hidden="true" />
                    <span>{t('console.item.preview')}</span>
                  </button>
                ) : (
                  <a
                    className="media-open"
                    href={entry.url}
                    target="_blank"
                    rel="noreferrer noopener"
                    aria-label={t('console.item.fullView')}
                    title={t('console.item.fullView')}
                  >
                    <Maximize2 size={12} aria-hidden="true" />
                    <span>{t('console.item.fullView')}</span>
                  </a>
                )}
                <a
                  className="icon-button icon-button--ghost media-download"
                  href={entry.url}
                  download
                  aria-label={t('console.item.downloadVideo')}
                  title={t('console.item.downloadVideo')}
                >
                  <Download size={13} aria-hidden="true" />
                </a>
              </figcaption>
            </figure>
          );
        }
        if (entry.kind === 'audio') {
          return (
            <figure
              className="media-card"
              key={`${entry.url}-${index}`}
              data-local-path={entry.path ?? undefined}
              data-media-url={entry.url}
              data-media-token={entry.media ?? undefined}
              data-media-kind={entry.kind}
              data-media-name={label || undefined}
            >
              <div className="media-frame media-frame--audio">
                <audio
                  controls
                  preload={eager ? 'metadata' : 'none'}
                  src={entry.url}
                />
              </div>
              <figcaption>
                <Music size={12} aria-hidden="true" />
                <span className="media-name">{label || t('console.item.audio')}</span>
                {size ? <span className="media-size">{size}</span> : null}
                {onOpen ? (
                  <button
                    type="button"
                    className="media-open"
                    aria-label={t('console.item.previewInPanel')}
                    title={t('console.item.previewInPanel')}
                    onClick={() => onOpen(entry)}
                  >
                    <Maximize2 size={12} aria-hidden="true" />
                    <span>{t('console.item.preview')}</span>
                  </button>
                ) : (
                  <a
                    className="media-open"
                    href={entry.url}
                    target="_blank"
                    rel="noreferrer noopener"
                    aria-label={t('console.item.fullView')}
                    title={t('console.item.fullView')}
                  >
                    <Maximize2 size={12} aria-hidden="true" />
                    <span>{t('console.item.fullView')}</span>
                  </a>
                )}
              </figcaption>
            </figure>
          );
        }
        return (
          <figure
            className="media-card media-card--file"
            key={`${entry.url}-${index}`}
            data-local-path={entry.path ?? undefined}
            data-media-url={entry.url}
            data-media-token={entry.media ?? undefined}
            data-media-kind={entry.kind}
            data-media-name={label || undefined}
          >
            <figcaption>
              {onOpen ? (
                <button
                  type="button"
                  className="media-file-link"
                  onClick={() => onOpen(entry)}
                >
                  {label || t('console.artifact.file')}
                </button>
              ) : (
                <a href={entry.url} download={label || undefined}>
                  {label || t('console.artifact.file')}
                </a>
              )}
              {size ? <span className="media-size">{size}</span> : null}
            </figcaption>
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
