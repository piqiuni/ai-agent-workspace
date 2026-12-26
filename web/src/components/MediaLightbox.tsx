import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Minimize2,
  X,
} from 'lucide-react';
import type { MediaRef } from '../lib/api';
import { basename } from '../lib/format';
import {
  diagnoseImageFailure,
  formatMediaError,
  type MediaErrorDiagnosis,
} from '../lib/mediaError';
import { useT } from '../i18n/store';

/**
 * Fullscreen transcript media viewer. It only receives already-validated
 * transcript media references; no URL is accepted from the DOM at open time.
 */
export function MediaLightbox({
  media,
  initialIndex = 0,
  onClose,
}: {
  media: readonly MediaRef[];
  initialIndex?: number;
  onClose: () => void;
}) {
  const { t } = useT();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [index, setIndex] = useState(
    Math.min(Math.max(0, initialIndex), Math.max(0, media.length - 1)),
  );
  const [actualSize, setActualSize] = useState(false);
  const [failed, setFailed] = useState(false);
  const [diagnosis, setDiagnosis] = useState<MediaErrorDiagnosis | null>(null);
  const entry = media[index] ?? media[0];
  const entryUrl = entry?.url ?? '';

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  useEffect(() => {
    setFailed(false);
    setDiagnosis(null);
    setActualSize(false);
  }, [index]);

  useEffect(() => {
    if (!failed || !entryUrl) return;
    let active = true;
    void diagnoseImageFailure(entryUrl).then((result) => {
      if (active) setDiagnosis(result);
    });
    return () => {
      active = false;
    };
  }, [failed, entryUrl]);

  const hasMultiple = media.length > 1;

  const move = useCallback(
    (delta: number) => {
      setIndex((current) => (current + delta + media.length) % media.length);
    },
    [media.length],
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      } else if (event.key === 'ArrowLeft' && hasMultiple) {
        event.preventDefault();
        move(-1);
      } else if (event.key === 'ArrowRight' && hasMultiple) {
        event.preventDefault();
        move(1);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [hasMultiple, move, onClose]);

  if (!entry) return null;
  const failureReason = failed ? formatMediaError(diagnosis ?? undefined, t) : null;
  const label = entry.name ?? entry.path ? basename(entry.name ?? entry.path ?? '') : '';
  const fallback = entry.kind === 'video' ? t('console.item.video') : t('console.item.attachedImage');
  const title = label || fallback;

  const dialog = (
    <div
      className="media-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={t('console.item.fullView')}
      tabIndex={-1}
      ref={dialogRef}
    >
      <button
        type="button"
        className="media-lightbox__backdrop"
        aria-label={t('console.item.closeViewer')}
        onClick={onClose}
      />
      <div className="media-lightbox__shell">
        <header className="media-lightbox__head">
          <span className="media-lightbox__title" title={entry.url}>{title}</span>
          <span className="media-lightbox__meta">
            {hasMultiple ? `${index + 1} / ${media.length}` : entry.kind}
          </span>
          <button
            type="button"
            className="icon-button media-lightbox__close"
            aria-label={t('console.item.closeViewer')}
            title={t('console.item.closeViewer')}
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div
          className={`media-lightbox__stage${
            actualSize ? ' media-lightbox__stage--actual' : ''
          }`}
          data-media-lightbox-kind={entry.kind}
        >
          {entry.kind === 'image' && !failed ? (
            <img
              className="media-lightbox__image"
              src={entry.url}
              alt={title}
              onError={() => setFailed(true)}
            />
          ) : entry.kind === 'video' ? (
            <video className="media-lightbox__video" src={entry.url} controls preload="metadata">
              {title}
            </video>
          ) : null}
          {failed ? (
            <div className="media-lightbox__error" role="status">
              <span>{t('console.item.imageUnavailable')}</span>
              {failureReason ? (
                <span className="media-lightbox__reason" title={failureReason}>
                  {failureReason}
                </span>
              ) : null}
              <code>{title}</code>
            </div>
          ) : null}
        </div>

        <footer className="media-lightbox__foot">
          {hasMultiple ? (
            <div className="media-lightbox__carousel">
              <button
                type="button"
                className="icon-button"
                aria-label={t('console.item.previousImage')}
                title={t('console.item.previousImage')}
                onClick={() => move(-1)}
              >
                <ChevronLeft size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label={t('console.item.nextImage')}
                title={t('console.item.nextImage')}
                onClick={() => move(1)}
              >
                <ChevronRight size={16} aria-hidden="true" />
              </button>
            </div>
          ) : null}
          <button
            type="button"
            className="button button--small button--ghost media-lightbox__size"
            aria-pressed={actualSize}
            onClick={() => setActualSize((value) => !value)}
          >
            {actualSize ? (
              <Minimize2 size={13} aria-hidden="true" />
            ) : (
              <Maximize2 size={13} aria-hidden="true" />
            )}
            <span>
              {actualSize
                ? t('console.item.fitToWindow')
                : t('console.item.originalSize')}
            </span>
          </button>
          <a
            className="button button--small button--ghost"
            href={entry.url}
            target="_blank"
            rel="noreferrer noopener"
          >
            {t('console.item.fullView')}
          </a>
        </footer>
      </div>
    </div>
  );

  return typeof document !== 'undefined' && document.body
    ? createPortal(dialog, document.body)
    : dialog;
}
