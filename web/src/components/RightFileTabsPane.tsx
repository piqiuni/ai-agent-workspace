import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Braces, Check, Copy, Download, ExternalLink, File, FileCode, FileText, Film,
  FolderOpen, Image as ImageIcon, ListX, Maximize2, Music, X, ZoomIn, ZoomOut,
} from 'lucide-react';
import type { Host, MediaRef } from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { basename, formatBytes } from '../lib/format';
import { renderHighlightedCodeLines, renderMarkdown } from '../lib/markdown';
import {
  codeLanguageForMedia, fileExtensionOf, formatPreviewText,
  isImageMedia, isTextualMedia, mediaDownloadUrl, mediaTabIdOf,
} from '../lib/mediaTabs';
import { useT } from '../i18n/store';
import { useMediaTabContextMenu, useMediaTabTextLoader } from './rightFileTabsHelpers';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../styles/components/56-media-tabs.css');
}

const ZOOM_STEPS = [0.05, 0.1, 0.15, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;

export interface RightFileTabsPaneProps {
  tabs: MediaRef[];
  activeTabId: string | null;
  hostId: string | null;
  hostKind?: Host['kind'] | null;
  sessionCwd?: string | null;
  openError?: string;
  onDismissOpenError?: () => void;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs: (keepTabId: string) => void;
  onRevealFile?: (tab: MediaRef) => void;
  onOpenDefault?: (tab: MediaRef) => void;
  onCopyPath?: (tab: MediaRef) => void;
  onDownloadFile?: (tab: MediaRef) => void;
}

function TabFileIcon({ tab }: { tab: MediaRef }) {
  if (isImageMedia(tab)) return <ImageIcon size={12} aria-hidden="true" />;
  if (tab.kind === 'video') return <Film size={12} aria-hidden="true" />;
  if (tab.kind === 'audio') return <Music size={12} aria-hidden="true" />;
  const ext = fileExtensionOf(tab.name ?? tab.path ?? '');
  if (ext === 'json' || ext === 'jsonl') return <Braces size={12} aria-hidden="true" />;
  if (['ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'c', 'cpp', 'java', 'css', 'html', 'sh', 'ps1'].includes(ext)) {
    return <FileCode size={12} aria-hidden="true" />;
  }
  if (isTextualMedia(tab)) return <FileText size={12} aria-hidden="true" />;
  return <File size={12} aria-hidden="true" />;
}

export function RightFileTabsPane({
  tabs, activeTabId, hostId, hostKind = null, sessionCwd = null,
  openError = '', onDismissOpenError, onSelectTab, onCloseTab, onCloseOtherTabs,
  onRevealFile, onOpenDefault, onCopyPath, onDownloadFile,
}: RightFileTabsPaneProps) {
  const { t } = useT();
  const safeTabs = Array.isArray(tabs) ? tabs : [];
  const activeTab = safeTabs.find((entry) => mediaTabIdOf(entry) === activeTabId) ?? safeTabs.at(-1) ?? null;
  const resolvedActiveId = activeTab ? mediaTabIdOf(activeTab) : null;

  const [zoomMode, setZoomMode] = useState<'fit' | 'actual' | 'custom'>('fit');
  const [zoomScale, setZoomScale] = useState(1);
  const imageRef = useRef<HTMLImageElement>(null);
  const [measurement, setMeasurement] = useState<{ url: string; width: number; height: number; fit: number } | null>(null);
  const imageDims = measurement && measurement.url === activeTab?.url ? measurement : null;
  const displayScale = zoomMode === 'fit' ? imageDims?.fit : zoomScale;
  const [mdRenderMode, setMdRenderMode] = useState<'code' | 'rendered'>('code');
  const [copiedContent, setCopiedContent] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const panelId = useId();

  useEffect(() => {
    setZoomMode('fit');
    setZoomScale(1);
    setCopiedContent(false);
    setCopiedPath(false);
    const strip = stripRef.current;
    if (!strip || !resolvedActiveId) return;
    const activeEl = Array.from(strip.children).find(
      (node) => node instanceof HTMLElement && node.dataset.mediaTabId === resolvedActiveId,
    );
    if (activeEl instanceof HTMLElement && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [resolvedActiveId]);

  useEffect(() => {
    const image = imageRef.current;
    if (!image || !activeTab || zoomMode !== 'fit') return;
    const measure = () => {
      if (!image.naturalWidth || !image.clientWidth) return;
      setMeasurement({ url: activeTab.url, width: image.naturalWidth, height: image.naturalHeight,
        fit: image.clientWidth / image.naturalWidth });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(image);
    image.addEventListener('load', measure);
    measure();
    return () => {
      observer.disconnect();
      image.removeEventListener('load', measure);
    };
  }, [activeTab?.url, zoomMode]);

  const activeIsImage = activeTab ? isImageMedia(activeTab) : false;
  const activeIsTextual = activeTab ? !activeIsImage && isTextualMedia(activeTab) : false;
  const activeLanguage = activeTab ? codeLanguageForMedia(activeTab) : 'txt';
  const activeIsMarkdown = activeIsTextual && activeLanguage === 'md';

  const textState = useMediaTabTextLoader({
    activeTab, resolvedActiveId, activeIsTextual, hostId, sessionCwd,
    fallbackError: t('console.error.openFile'),
  });

  useMediaTabContextMenu({
    stripRef, tabs: safeTabs, hostId, sessionCwd,
    onCloseTab, onCloseOtherTabs, onRevealFile, onOpenDefault, onCopyPath, onDownloadFile, t,
  });

  const rawLoadedText = textState.tabId === resolvedActiveId ? textState.text : '';
  const formattedText = useMemo(
    () => formatPreviewText(rawLoadedText, activeLanguage),
    [activeLanguage, rawLoadedText],
  );

  if (safeTabs.length === 0 && !openError) return null;

  const stepZoom = (delta: 1 | -1) => {
    const base = displayScale ?? 1;
    const next =
      delta > 0
        ? ZOOM_STEPS.find((step) => step > base + 0.01) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]!
        : [...ZOOM_STEPS].reverse().find((step) => step < base - 0.01) ?? ZOOM_STEPS[0]!;
    setZoomScale(next);
    setZoomMode(next === 1 ? 'actual' : 'custom');
  };

  const handleCopyContent = async () => {
    const payload = formattedText.text || rawLoadedText;
    if (!payload) return;
    try {
      await desktopBridge.copyText(payload);
      setCopiedContent(true);
      window.setTimeout(() => setCopiedContent(false), 1600);
    } catch {
      setCopiedContent(false);
    }
  };

  const handleCopyPathClick = () => {
    if (!activeTab) return;
    if (onCopyPath) onCopyPath(activeTab);
    else void desktopBridge.copyText(activeTab.path ?? activeTab.name ?? activeTab.url);
    setCopiedPath(true);
    window.setTimeout(() => setCopiedPath(false), 1600);
  };

  const activePath = activeTab?.path ?? activeTab?.name ?? activeTab?.url ?? '';
  const activeTitle = activeTab ? activeTab.name ?? basename(activeTab.path ?? activeTab.url) : '';
  const isLocalHost = hostKind === 'local' || hostKind === null;
  const canOperateLocalFile = Boolean(activeTab?.path && hostId && isLocalHost);

  return (
    <section className="media-tabs-pane" data-testid="right-file-tabs-pane">
      {safeTabs.length > 0 ? (
        <div className="media-tabs-strip-row">
          <div ref={stripRef} className="media-tabs-strip" role="tablist" aria-label={t('console.mediaTabs.tablist')}>
            {safeTabs.map((tab, index) => {
              const id = mediaTabIdOf(tab);
              const selected = id === resolvedActiveId;
              const label = tab.name ?? basename(tab.path ?? tab.url);
              return (
                <div
                  key={id}
                  role="tab"
                  aria-controls={panelId}
                  aria-label={label}
                  tabIndex={selected ? 0 : -1}
                  aria-selected={selected}
                  data-media-tab-id={id}
                  data-local-path={tab.path ?? undefined}
                  data-media-url={tab.url}
                  data-media-token={tab.media ?? undefined}
                  data-media-kind={tab.kind}
                  data-media-name={label}
                  className={`media-tab${selected ? ' is-active' : ''}`}
                  title={tab.path ?? label}
                  onClick={() => onSelectTab(id)}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget || event.altKey || event.ctrlKey || event.metaKey) return;
                    const count = safeTabs.length;
                    let next = index;
                    switch (event.key) {
                      case 'ArrowLeft': next = (index + count - 1) % count; break;
                      case 'ArrowRight': next = (index + 1) % count; break;
                      case 'Home': next = 0; break;
                      case 'End': next = count - 1; break;
                      case 'Delete':
                        event.preventDefault();
                        stripRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[index + 1 < count ? index + 1 : index - 1]?.focus();
                        onCloseTab(id);
                        return;
                      case 'Enter': case ' ': break;
                      default: return;
                    }
                    event.preventDefault();
                    stripRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
                    onSelectTab(mediaTabIdOf(safeTabs[next]!));
                  }}
                  onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
                  onAuxClick={(event) => {
                    if (event.button === 1) {
                      event.preventDefault();
                      onCloseTab(id);
                    }
                  }}
                >
                  <span className="media-tab__icon"><TabFileIcon tab={tab} /></span>
                  <span className="media-tab__name">{label}</span>
                  <button
                    type="button"
                    className="media-tab__close"
                    tabIndex={selected ? 0 : -1}
                    aria-label={t('console.mediaTabs.closeTab')}
                    title={t('console.mediaTabs.closeTab')}
                    onClick={(event) => { event.stopPropagation(); onCloseTab(id); }}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
          {safeTabs.length > 1 && resolvedActiveId ? (
            <button
              type="button"
              className="media-tabs-close-others"
              aria-label={t('console.mediaTabs.closeOtherTabs')}
              title={t('console.mediaTabs.closeOtherTabs')}
              onClick={() => onCloseOtherTabs(resolvedActiveId)}
            >
              <ListX size={12} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}

      {openError ? (
        <div className="media-tabs-error" role="alert">
          <span className="media-tabs-error__text">{openError}</span>
          {onDismissOpenError ? (
            <button type="button" className="media-tabs-error__close" aria-label={t('console.action.dismissError')} onClick={onDismissOpenError}>
              <X size={12} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}

      {activeTab ? (
        <>
          {activeIsImage ? (
            <div className="media-tabs-toolbar">
              <div className="media-tabs-toolbar__group">
                <button
                  type="button"
                  className={`media-tabs-chip${zoomMode === 'fit' ? ' is-active' : ''}`}
                  aria-pressed={zoomMode === 'fit'}
                  onClick={() => { setZoomMode('fit'); setZoomScale(1); }}
                >
                  <Maximize2 size={11} aria-hidden="true" />
                  <span>{t('console.mediaTabs.fitWindow')}</span>
                </button>
                <button
                  type="button"
                  className={`media-tabs-chip${zoomMode === 'actual' && zoomScale === 1 ? ' is-active' : ''}`}
                  aria-pressed={zoomMode === 'actual'}
                  onClick={() => { setZoomMode('actual'); setZoomScale(1); }}
                >
                  <span>{t('console.mediaTabs.actualSize')}</span>
                </button>
                <button type="button" className="media-tabs-icon-btn" disabled={!displayScale || displayScale <= ZOOM_STEPS[0]} aria-label={t('console.mediaTabs.zoomOut')} title={t('console.mediaTabs.zoomOut')} onClick={() => stepZoom(-1)}>
                  <ZoomOut size={12} aria-hidden="true" />
                </button>
                <span className="media-tabs-meta media-tabs-zoom" aria-live="polite">
                  {displayScale ? `${Math.max(1, Math.round(displayScale * 100))}%` : '...'}
                </span>
                <button type="button" className="media-tabs-icon-btn" disabled={!displayScale || displayScale >= ZOOM_STEPS[ZOOM_STEPS.length - 1]!} aria-label={t('console.mediaTabs.zoomIn')} title={t('console.mediaTabs.zoomIn')} onClick={() => stepZoom(1)}>
                  <ZoomIn size={12} aria-hidden="true" />
                </button>
              </div>
              <div className="media-tabs-toolbar__meta">
                {imageDims ? <span>{`${imageDims.width} × ${imageDims.height}`}</span> : null}
                {activeTab.bytes != null ? <span>{formatBytes(activeTab.bytes)}</span> : null}
              </div>
            </div>
          ) : activeIsTextual ? (
            <div className="media-tabs-toolbar">
              <div className="media-tabs-toolbar__group">
                <span className="media-tabs-lang">
                  {formattedText.formattedJson ? t('console.mediaTabs.formattedJson') : activeLanguage.toUpperCase()}
                </span>
                {activeIsMarkdown ? (
                  <>
                    <button type="button" aria-pressed={mdRenderMode === 'code'} className={`media-tabs-chip${mdRenderMode === 'code' ? ' is-active' : ''}`} onClick={() => setMdRenderMode('code')}>
                      {t('console.mediaTabs.markdownSource')}
                    </button>
                    <button type="button" aria-pressed={mdRenderMode === 'rendered'} className={`media-tabs-chip${mdRenderMode === 'rendered' ? ' is-active' : ''}`} onClick={() => setMdRenderMode('rendered')}>
                      {t('console.mediaTabs.markdownPreview')}
                    </button>
                  </>
                ) : null}
              </div>
              <div className="media-tabs-toolbar__group">
                {activeTab.bytes != null ? <span className="media-tabs-meta">{formatBytes(activeTab.bytes)}</span> : null}
                <button type="button" className={`media-tabs-chip${copiedContent ? ' is-copied' : ''}`} disabled={!rawLoadedText} onClick={() => void handleCopyContent()}>
                  {copiedContent ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                  <span>{copiedContent ? t('console.mediaTabs.copiedContent') : t('console.mediaTabs.copyContent')}</span>
                </button>
              </div>
            </div>
          ) : null}

          <div
            id={panelId}
            role="tabpanel"
            aria-label={activeTitle}
            className="media-tabs-body"
            data-local-path={activeTab.path ?? undefined}
            data-media-url={activeTab.url}
            data-media-token={activeTab.media ?? undefined}
            data-media-kind={activeTab.kind}
            data-media-name={activeTitle}
          >
            {activeIsImage ? (
              <div className={`media-tabs-image-stage media-tabs-image-stage--${zoomMode === 'fit' ? 'fit' : 'scroll'}`}>
                <img
                  ref={imageRef}
                  key={activeTab.url}
                  className={`media-tabs-image${zoomMode === 'fit' ? ' media-tabs-image--fit' : ' media-tabs-image--zoom'}`}
                  src={activeTab.url}
                  alt={activeTitle || t('console.artifact.file')}
                  style={zoomMode !== 'fit' && imageDims ? { width: `${Math.round(imageDims.width * zoomScale)}px` } : undefined}
                />
              </div>
            ) : activeTab.kind === 'video' ? (
              <video className="artifact-preview-video" controls preload="metadata" src={activeTab.url} />
            ) : activeTab.kind === 'audio' ? (
              <audio className="artifact-preview-audio" controls preload="metadata" src={activeTab.url} />
            ) : activeIsTextual ? (
              textState.loading ? (
                <div className="media-tabs-status">{t('console.artifact.loadingFile')}</div>
              ) : textState.error ? (
                <div className="media-tabs-error-inline">{textState.error}</div>
              ) : !rawLoadedText ? (
                <div className="media-tabs-status">{t('console.mediaTabs.emptyFile')}</div>
              ) : activeIsMarkdown && mdRenderMode === 'rendered' ? (
                <div className="media-tabs-markdown">{renderMarkdown(rawLoadedText, `media-md-${resolvedActiveId ?? 'view'}`)}</div>
              ) : (
                <div className="media-tabs-code-scroll">
                  <pre className="media-tabs-code">
                    <code>{renderHighlightedCodeLines(formattedText.lines, activeLanguage, `media-tab-${resolvedActiveId ?? 'code'}`)}</code>
                  </pre>
                </div>
              )
            ) : (
              <div className="media-tabs-status">{t('console.artifact.noInlinePreview')}</div>
            )}
          </div>

          <footer className="media-tabs-footer">
            <div className="media-tabs-path" title={activePath}>{activePath}</div>
            <div className="media-tabs-actions">
              <button
                type="button"
                className="media-tabs-action-btn"
                aria-label={t('console.mediaTabs.revealInFolder')}
                disabled={!canOperateLocalFile}
                title={canOperateLocalFile ? t('console.mediaTabs.revealInFolder') : t('console.mediaTabs.localOnlyHint')}
                onClick={() => onRevealFile?.(activeTab)}
              >
                <FolderOpen size={12} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="media-tabs-action-btn"
                aria-label={t('console.mediaTabs.openDefault')}
                disabled={!canOperateLocalFile}
                title={canOperateLocalFile ? t('console.mediaTabs.openDefault') : t('console.mediaTabs.localOnlyHint')}
                onClick={() => onOpenDefault?.(activeTab)}
              >
                <ExternalLink size={12} aria-hidden="true" />
              </button>
              <button type="button" className={`media-tabs-action-btn${copiedPath ? ' is-copied' : ''}`}
                aria-label={copiedPath ? t('console.mediaTabs.copiedPath') : t('console.mediaTabs.copyPath')}
                title={copiedPath ? t('console.mediaTabs.copiedPath') : t('console.mediaTabs.copyPath')} onClick={handleCopyPathClick}>
                {copiedPath ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
              </button>
              {onDownloadFile ? (
                <button type="button" className="media-tabs-action-btn" title={t('console.mediaTabs.download')} aria-label={t('console.mediaTabs.download')} onClick={() => onDownloadFile(activeTab)}>
                  <Download size={12} aria-hidden="true" />
                </button>
              ) : (
                <a className="media-tabs-action-btn" title={t('console.mediaTabs.download')} aria-label={t('console.mediaTabs.download')} href={mediaDownloadUrl(activeTab.url)} download={activeTitle || undefined}>
                  <Download size={12} aria-hidden="true" />
                </a>
              )}
            </div>
          </footer>
        </>
      ) : null}
    </section>
  );
}
