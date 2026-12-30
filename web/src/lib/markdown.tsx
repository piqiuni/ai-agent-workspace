import { Fragment, memo, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Check, FileText, Image as ImageIcon } from 'lucide-react';
import { desktopBridge } from './desktop';
import type { CodeWhitespaceMode } from './prefs';
import type { MediaRef } from './api';
import { basename } from './format';
import { MediaLightbox } from '../components/MediaLightbox';
import { MarkdownCopyButton } from '../components/markdown/MarkdownCopyButton';
import { extractExactCodeBlockSource, stripMarkdownQuotePrefixes } from './copyFidelity';
import { MathFormula } from '../components/MathFormula';
import { tokenizeInlineMath } from './mathRender';
import { isSandboxSchemeUrl, resolveSandboxFileLink } from './sandboxLinks';
import { useT } from '../i18n/store';

export interface MarkdownMediaOptions {
  media?: readonly MediaRef[];
  onOpenMediaIndex?: (index: number) => void;
}

interface MediaLookupEntry {
  viewableIndex: number;
  displayIndex: number;
  media: MediaRef;
  label: string;
}

interface MediaLookup {
  byUrl: Map<string, MediaLookupEntry>;
  byPath: Map<string, MediaLookupEntry>;
  byBasename: Map<string, MediaLookupEntry>;
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg)$/i;
const INLINE_TOKEN_RE =
  /(`[^`\n]+`|\*\*\*(?:[^*\n]|\*(?!\*\*))+?\*\*\*|\*\*(?:[^*\n]|\*(?!\*))+?\*\*|\*(?:[^*\n])+?\*|!?\[[^\]\n]+\]\((?:<[^>\n]+>|[^)\s]+)\))/g;
const LINK_TOKEN_RE = /^!?\[([^\]]+)\]\((?:<([^>\n]+)>|([^)\n]+))\)$/;
const STRIP_SEP_RE = /^[\s,，、;；·|]*$/;

function normalizeMediaPathKey(raw: string): string {
  const slashed = raw.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(slashed) ? slashed.toLowerCase() : slashed;
}

function stripUrlSuffix(raw: string): string {
  return raw.split(/[?#]/, 1)[0] ?? raw;
}

function buildMediaLookup(media?: readonly MediaRef[]): MediaLookup | null {
  if (!media || media.length === 0) return null;
  const viewable = media.filter((entry) => entry.kind === 'image' || entry.kind === 'video');
  const byUrl = new Map<string, MediaLookupEntry>();
  const byPath = new Map<string, MediaLookupEntry>();
  const baseCounts = new Map<string, number>();
  const baseFirst = new Map<string, MediaLookupEntry>();
  let displayIndex = 0;

  viewable.forEach((entry, viewableIndex) => {
    if (entry.kind !== 'image') return;
    const rawLabel = entry.name || entry.path || stripUrlSuffix(entry.url) || '';
    const label = basename(rawLabel) || 'image';
    const record: MediaLookupEntry = { viewableIndex, displayIndex, media: entry, label };
    displayIndex += 1;
    if (entry.url) byUrl.set(entry.url.trim(), record);
    const localPath = entry.path ? localPathOf(entry.path) ?? entry.path : null;
    if (localPath) byPath.set(normalizeMediaPathKey(localPath), record);
    const entryBases = new Set<string>();
    for (const candidate of [entry.name, localPath, !entry.url.startsWith('/api/') ? stripUrlSuffix(entry.url) : null]) {
      if (!candidate) continue;
      const base = basename(candidate).trim().toLowerCase();
      if (base && IMAGE_EXT_RE.test(base)) entryBases.add(base);
    }
    for (const base of entryBases) {
      baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
      if (!baseFirst.has(base)) baseFirst.set(base, record);
    }
  });

  if (displayIndex === 0) return null;
  const byBasename = new Map<string, MediaLookupEntry>();
  for (const [base, count] of baseCounts) {
    if (count === 1) byBasename.set(base, baseFirst.get(base)!);
  }
  return { byUrl, byPath, byBasename };
}

function resolveMediaRef(rawHref: string, isImage: boolean, lookup: MediaLookup | null): MediaLookupEntry | null {
  if (!lookup || !rawHref) return null;
  const trimmed = rawHref.trim().replace(/^<(.+)>$/, '$1').trim();
  if (!trimmed) return null;
  const byExactUrl = lookup.byUrl.get(trimmed);
  if (byExactUrl) return byExactUrl;
  const local = localPathOf(trimmed);
  const pathCandidate = local ?? stripUrlSuffix(trimmed);
  const byFullPath = lookup.byPath.get(normalizeMediaPathKey(pathCandidate));
  if (byFullPath) return byFullPath;
  if (!isImage && !IMAGE_EXT_RE.test(pathCandidate)) return null;
  const base = basename(pathCandidate).trim().toLowerCase();
  return base ? lookup.byBasename.get(base) ?? null : null;
}

function compactMediaLabel(rawLabel: string, fallback: string): string {
  const cleaned = (/^`([^`\n]+)`$/.exec(rawLabel)?.[1] ?? rawLabel).replace(/[*_`]/g, '').trim();
  if (!cleaned) return fallback;
  const looksLikePath = localPathOf(cleaned) !== null || /[\\/]/.test(cleaned);
  return (looksLikePath ? basename(cleaned) : cleaned) || fallback;
}

const SAFE_LINK = /^(https?:\/\/|mailto:|\/|#)/i;
const SAFE_IMAGE = /^(https?:\/\/|\/)/i;
const UNSAFE_SCHEME = /^(?:javascript|vbscript|data):/i;
const LOCAL_FILE =
  /^(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/][^\\/\s]+|\/(?:home|homes|tmp|root|Users|mnt|opt|var|srv|Volumes|etc|workspace)\/|~[\\/])/;

const CODE_TOKEN_RE =
  /(\/\/.*$|#.*$|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:export|import|from|async|await|function|const|let|var|class|interface|type|return|if|else|for|while|switch|case|break|def|lambda|with|as|pass|yield|pub|fn|struct|enum|impl|match|mut|None|True|False|true|false|null|undefined)\b|\b(?:Promise|Record|string|number|boolean|void|int|float|str|bool|dict|list|Result|Option|Vec|String)\b|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*(?=\s*\()|(?:===|!==|=>|->|>=|<=|\?\?|\|\||&&))/;

const CONTROL_KEYWORDS = new Set(['return', 'if', 'else', 'for', 'while', 'switch', 'case', 'break', 'import', 'export', 'from', 'await', 'yield', 'with', 'as', 'match', 'pass']);
const TYPE_KEYWORDS = new Set(['Promise', 'Record', 'string', 'number', 'boolean', 'void', 'int', 'float', 'str', 'bool', 'dict', 'list', 'Result', 'Option', 'Vec', 'String']);

function renderWhitespaceChunk(text: string, mode: CodeWhitespaceMode, keyBase: string): ReactNode {
  if (mode === 'none' || (!text.includes(' ') && !text.includes('\t'))) return text;
  const nodes: ReactNode[] = [];
  const markerClass = mode === 'selection' ? 'code-ws-marker code-ws-marker--selection' : 'code-ws-marker';
  let buffer = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t') {
      if (buffer) { nodes.push(buffer); buffer = ''; }
      nodes.push(<span className={markerClass} key={`${keyBase}-ws-${i}`}>{ch === '\t' ? '→\t' : '·'}</span>);
    } else {
      buffer += ch;
    }
  }
  if (buffer) nodes.push(buffer);
  return nodes;
}

function tokenizeCodeLine(
  line: string,
  language: string,
  whitespace: CodeWhitespaceMode,
  keyBase: string,
): ReactNode {
  if (!line) return ' ';
  const lang = language.toLowerCase();
  if (lang === 'diff' || lang === 'patch') {
    return renderWhitespaceChunk(line, whitespace, keyBase);
  }
  const nodes: ReactNode[] = [];
  let rest = line;
  let tokenIndex = 0;
  while (rest.length > 0) {
    const match = CODE_TOKEN_RE.exec(rest);
    if (!match || match.index === undefined) {
      nodes.push(renderWhitespaceChunk(rest, whitespace, `${keyBase}-tail-${tokenIndex}`));
      break;
    }
    if (match.index > 0) {
      nodes.push(
        renderWhitespaceChunk(rest.slice(0, match.index), whitespace, `${keyBase}-gap-${tokenIndex}`),
      );
    }
    const token = match[0];
    let cls = 'code-tok-kw';
    if (token.startsWith('//') || (token.startsWith('#') && lang !== 'css')) {
      cls = 'code-tok-cmt';
    } else if (token.startsWith('"') || token.startsWith("'") || token.startsWith('`')) {
      cls = 'code-tok-str';
    } else if (/^\d/.test(token)) {
      cls = 'code-tok-num';
    } else if (/^(?:===|!==|=>|->|>=|<=|\?\?|\|\||&&)$/.test(token)) {
      cls = 'code-tok-op';
    } else if (TYPE_KEYWORDS.has(token)) {
      cls = 'code-tok-type';
    } else if (CONTROL_KEYWORDS.has(token)) {
      cls = 'code-tok-ctrl';
    } else if (
      !/^(?:export|import|from|async|await|function|const|let|var|class|interface|type|return|if|else|for|while|switch|case|break|def|lambda|with|as|pass|yield|pub|fn|struct|enum|impl|match|mut|None|True|False|true|false|null|undefined)$/.test(
        token,
      )
    ) {
      cls = 'code-tok-fn';
    }
    nodes.push(
      <span className={cls} key={`${keyBase}-tok-${tokenIndex}`}>
        {renderWhitespaceChunk(token, whitespace, `${keyBase}-tok-${tokenIndex}`)}
      </span>,
    );
    rest = rest.slice(match.index + token.length);
    tokenIndex += 1;
  }
  return nodes;
}

/** Render syntax-highlighted code lines compatible with VS Code theme tokens & CSS line numbers. */
export function renderHighlightedCodeLines(
  lines: readonly string[],
  language = '',
  keyBase = 'code',
  whitespace: CodeWhitespaceMode = 'none',
): ReactNode[] {
  const isDiff = language.toLowerCase() === 'diff' || language.toLowerCase() === 'patch';
  return lines.map((line, lineIndex) => {
    let extra = '';
    if (isDiff) {
      if (line.startsWith('+') && !line.startsWith('+++')) extra = ' code-line--add';
      else if (line.startsWith('-') && !line.startsWith('---')) extra = ' code-line--del';
      else if (line.startsWith('@@')) extra = ' code-line--hunk';
    }
    return (
      <span className={`code-line${extra}`} key={`${keyBase}-l-${lineIndex}`}>
        <span>{tokenizeCodeLine(line, language, whitespace, `${keyBase}-l-${lineIndex}`)}</span>
      </span>
    );
  });
}

export function localPathOf(url: string, workspaceRoot?: string | null): string | null {
  let raw = url.trim();
  if (raw.startsWith('<') && raw.endsWith('>')) {
    raw = raw.slice(1, -1).trim();
  }
  if (!raw || UNSAFE_SCHEME.test(raw)) return null;
  if (isSandboxSchemeUrl(raw)) {
    return resolveSandboxFileLink(raw, workspaceRoot)?.path ?? null;
  }
  if (/^file:\/\//i.test(raw)) {
    raw = raw.replace(/^file:\/\//i, '');
    if (/^\/+[A-Za-z]:[\\/]/.test(raw)) {
      raw = raw.replace(/^\/+([A-Za-z]:[\\/])/, '$1');
    }
  }
  try {
    if (/%[0-9A-Fa-f]{2}/.test(raw)) {
      raw = decodeURIComponent(raw);
    }
  } catch {
    /* keep original path if percent-decoding fails */
  }
  const clean = raw
    .replace(/#L\d+(?:-L?\d+)?$/i, '')
    .replace(/:(\d+)(?::\d+)?(?:-\d+)?$/, '');
  return LOCAL_FILE.test(clean) ? clean : null;
}

function MediaRefChip({
  entry,
  label,
  onOpenMediaIndex,
}: {
  entry: MediaLookupEntry;
  label: string;
  onOpenMediaIndex?: (index: number) => void;
}) {
  const { t } = useT();
  const compactLabel = compactMediaLabel(label, entry.label);
  const num = entry.displayIndex + 1;
  const title = t('console.item.openImageRef', { index: num, name: entry.media.path || entry.label });
  return (
    <button
      type="button"
      className="md-media-ref-chip"
      data-media-index={entry.viewableIndex}
      aria-label={title}
      title={title}
      onClick={() => onOpenMediaIndex?.(entry.viewableIndex)}
    >
      <ImageIcon size={11} aria-hidden="true" className="md-media-ref-chip__icon" />
      <span className="md-media-ref-chip__num">#{num}</span>
      <span className="md-media-ref-chip__label">{compactLabel}</span>
    </button>
  );
}

function LocalFilePill({ label, filePath, onOpenFile }: { label: string; filePath: string; onOpenFile?: (path: string) => void }) {
  const [copied, setCopied] = useState(false);
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    const forceCopy = event.altKey || event.shiftKey || !onOpenFile;
    if (!forceCopy && onOpenFile) { onOpenFile(filePath); return; }
    void Promise.resolve(desktopBridge.copyText(filePath))
      .then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1400); })
      .catch(() => setCopied(false));
  };
  return (
    <button type="button" className={`md-file-link md-file-pill${copied ? ' is-copied' : ''}`} data-local-path={filePath} title={filePath} onClick={handleClick}>
      {copied ? <Check size={12} aria-hidden="true" className="md-file-pill__icon" /> : <FileText size={12} aria-hidden="true" className="md-file-pill__icon" />}
      <span className="md-file-pill__label">{label}</span>
    </button>
  );
}

function MarkdownImage({ src, label }: { src: string; label: string }) {
  const trigger = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const alt = label || 'Markdown image';
  const entry: MediaRef = { kind: 'image', url: src, name: alt };
  return (
    <>
      <button type="button" className="md-image" aria-label={alt} title={alt} ref={trigger} data-md-image={src} onClick={() => setOpen(true)}>
        {failed ? <span className="md-image__missing">{alt}</span> : <img src={src} alt={alt} loading="lazy" decoding="async" onError={() => setFailed(true)} />}
      </button>
      {open ? <MediaLightbox media={[entry]} onClose={() => { setOpen(false); trigger.current?.focus(); }} /> : null}
    </>
  );
}

const BARE_LOCAL_PATH_RE =
  /((?:file:\/\/\/?|sandbox:\/\/\/?)?(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/][^\\/\s]+|\/(?:home|homes|tmp|root|Users|mnt|opt|var|srv|Volumes)\/|~[\\/])[^\s<>()'"`\]]+)/g;

interface MediaCtx {
  lookup: MediaLookup | null;
  onOpenMediaIndex?: (index: number) => void;
}

function extractSoleMediaRefs(text: string, lookup: MediaLookup | null): { entry: MediaLookupEntry; label: string }[] | null {
  if (!lookup || !text.trim()) return null;
  INLINE_TOKEN_RE.lastIndex = 0;
  const refs: { entry: MediaLookupEntry; label: string }[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    if (!STRIP_SEP_RE.test(text.slice(cursor, match.index))) return null;
    const token = match[0];
    const link = LINK_TOKEN_RE.exec(token);
    if (!link) return null;
    const isImage = token.startsWith('!');
    const rawHref = (link[2] ?? link[3] ?? '').trim();
    const matched = resolveMediaRef(rawHref, isImage, lookup);
    if (!matched) return null;
    refs.push({ entry: matched, label: link[1] ?? '' });
    cursor = match.index + token.length;
  }
  if (!STRIP_SEP_RE.test(text.slice(cursor))) return null;
  return refs.length > 0 ? refs : null;
}

function renderPlainTextWithMathAndPaths(text: string, keyBase: string, onOpenFile?: (path: string) => void): ReactNode[] {
  const segments = tokenizeInlineMath(text);
  const out: ReactNode[] = [];
  segments.forEach((segment, segIdx) => {
    if (segment.kind === 'math') {
      out.push(<MathFormula key={`${keyBase}-math-${segIdx}`} tex={segment.tex} display={segment.display} />);
      return;
    }
    const chunk = segment.value;
    let cursor = 0;
    let match: RegExpExecArray | null;
    BARE_LOCAL_PATH_RE.lastIndex = 0;
    while ((match = BARE_LOCAL_PATH_RE.exec(chunk)) !== null) {
      const rawMatched = match[1] ?? match[0];
      const hasValidBoundary = match.index === 0 || /[\s(>'"：:，,（\[]/.test(chunk[match.index - 1] ?? '');
      if (!hasValidBoundary) continue;
      if (match.index > cursor) out.push(chunk.slice(cursor, match.index));
      const trimmed = rawMatched.replace(/[.,;:!?。，；！？、]+$/, '');
      const trailing = rawMatched.slice(trimmed.length);
      const parsedPath = localPathOf(trimmed);
      if (parsedPath && parsedPath.length > 3) {
        const base = parsedPath.replace(/\\/g, '/').split('/').filter(Boolean).pop() || parsedPath;
        out.push(<LocalFilePill key={`${keyBase}-bare-${segIdx}-${match.index}`} label={base} filePath={parsedPath} onOpenFile={onOpenFile} />);
        if (trailing) out.push(trailing);
      } else {
        out.push(rawMatched);
      }
      cursor = match.index + rawMatched.length;
    }
    if (cursor < chunk.length) out.push(chunk.slice(cursor));
  });
  return out;
}

const MAX_INLINE_DEPTH = 3;

function inlineText(
  text: string,
  keyBase: string,
  onOpenFile?: (path: string) => void,
  depth = 0,
  mediaCtx?: MediaCtx,
): ReactNode[] {
  if (!text) return [];
  if (depth >= MAX_INLINE_DEPTH) return [text];

  const tokenPattern = new RegExp(INLINE_TOKEN_RE.source, 'g');
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenPattern.exec(text)) !== null) {
    if (match.index > cursor) {
      nodes.push(...renderPlainTextWithMathAndPaths(text.slice(cursor, match.index), `${keyBase}-t-${match.index}`, onOpenFile));
    }
    const token = match[0];
    const key = `${keyBase}-${match.index}`;

    if (token.startsWith('`')) {
      const codeInner = token.slice(1, -1);
      const codeFilePath = localPathOf(codeInner);
      if (codeFilePath && !/\s/.test(codeFilePath) && codeFilePath.length > 3) {
        const base = codeFilePath.replace(/\\/g, '/').split('/').filter(Boolean).pop() || codeInner;
        nodes.push(<LocalFilePill key={key} label={base} filePath={codeFilePath} onOpenFile={onOpenFile} />);
      } else {
        nodes.push(<code className="md-code" key={key}>{codeInner}</code>);
      }
    } else if (token.startsWith('***')) {
      nodes.push(<strong key={key}><em>{inlineText(token.slice(3, -3), `${key}-bi`, onOpenFile, depth + 1, mediaCtx)}</em></strong>);
    } else if (token.startsWith('**')) {
      nodes.push(<strong key={key}>{inlineText(token.slice(2, -2), `${key}-b`, onOpenFile, depth + 1, mediaCtx)}</strong>);
    } else if (token.startsWith('*')) {
      nodes.push(<em key={key}>{inlineText(token.slice(1, -1), `${key}-i`, onOpenFile, depth + 1, mediaCtx)}</em>);
    } else {
      const isImage = token.startsWith('!');
      const link = LINK_TOKEN_RE.exec(token);
      const linkLabel = link?.[1] ?? '';
      const rawHref = (link?.[2] ?? link?.[3] ?? '').trim();
      const matchedMedia = link && rawHref ? resolveMediaRef(rawHref, isImage, mediaCtx?.lookup ?? null) : null;
      const filePath = !matchedMedia && rawHref ? localPathOf(rawHref) : null;
      if (matchedMedia) {
        nodes.push(<MediaRefChip key={key} entry={matchedMedia} label={linkLabel} onOpenMediaIndex={mediaCtx?.onOpenMediaIndex} />);
      } else if (link && filePath) {
        const cleanLabel = /^`([^`\n]+)`$/.exec(linkLabel)?.[1] ?? linkLabel;
        const baseFallback = filePath.replace(/\\/g, '/').split('/').filter(Boolean).pop() || filePath;
        nodes.push(<LocalFilePill key={key} label={cleanLabel || baseFallback} filePath={filePath} onOpenFile={onOpenFile} />);
      } else if (link && isImage && rawHref && SAFE_IMAGE.test(rawHref)) {
        nodes.push(<MarkdownImage key={key} src={rawHref} label={linkLabel.replace(/[*_`]/g, '').trim()} />);
      } else if (!isImage && link && rawHref && !UNSAFE_SCHEME.test(rawHref) && SAFE_LINK.test(rawHref)) {
        nodes.push(
          <a key={key} href={rawHref} target="_blank" rel="noreferrer noopener">
            {inlineText(linkLabel, `${key}-a`, onOpenFile, depth + 1, mediaCtx)}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    }
    cursor = match.index + token.length;
  }

  if (cursor < text.length) {
    nodes.push(...renderPlainTextWithMathAndPaths(text.slice(cursor), `${keyBase}-tail`, onOpenFile));
  }
  return nodes;
}

function splitTableRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < row.length; i += 1) {
    const ch = row[i]!;
    if (ch === '\\' && row[i + 1] === '|' && !inCode) {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

type TableAlign = 'left' | 'center' | 'right';

function isTableDivider(line: string): boolean {
  if (!line.includes('-')) return false;
  const trimmed = line.trim();
  if (!trimmed.includes('|') && !/^:?-{3,}:?$/.test(trimmed)) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{1,}:?$/.test(cell));
}

function parseTableAlignments(line: string): TableAlign[] {
  return splitTableRow(line).map((cell) => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}

function isTableStart(lines: readonly string[], index: number): boolean {
  const headerLine = lines[index] ?? '';
  const dividerLine = lines[index + 1] ?? '';
  if (!headerLine.includes('|') || !isTableDivider(dividerLine)) return false;
  if (dividerLine.includes('|')) return true;
  return splitTableRow(headerLine).length === 1;
}

function startsNonTableBlock(line: string): boolean {
  return (
    /^\s*```/.test(line) ||
    /^\s*\$\$/.test(line) ||
    /^#{1,4}\s/.test(line) ||
    /^\s*[-*+]\s/.test(line) ||
    /^\s*\d+\.\s/.test(line) ||
    /^>\s?/.test(line) ||
    /^\s*(---|\*\*\*)\s*$/.test(line)
  );
}

function startsBlock(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? '';
  return startsNonTableBlock(line) || isTableStart(lines, index);
}

export function renderMarkdown(
  source: string,
  keyBase = 'md',
  onOpenFile?: (path: string) => void,
  mediaOptions?: MarkdownMediaOptions,
): ReactNode {
  const mediaCtx: MediaCtx = {
    lookup: buildMediaLookup(mediaOptions?.media),
    onOpenMediaIndex: mediaOptions?.onOpenMediaIndex,
  };
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let pendingStrip: { entry: MediaLookupEntry; label: string }[] = [];
  let stripCount = 0;
  let index = 0;

  const flushStrip = () => {
    if (pendingStrip.length === 0) return;
    const stripKey = `${keyBase}-media-strip-${stripCount}`;
    stripCount += 1;
    const items = pendingStrip;
    pendingStrip = [];
    blocks.push(
      <div className="md-media-ref-strip" key={stripKey}>
        {items.map((item, idx) => (
          <MediaRefChip
            key={`${stripKey}-${item.entry.viewableIndex}-${idx}`}
            entry={item.entry}
            label={item.label}
            onOpenMediaIndex={mediaCtx.onOpenMediaIndex}
          />
        ))}
      </div>,
    );
  };

  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (!line.trim()) { index += 1; continue; }

    if (/^\s*\$\$(.+)\$\$\s*$/.test(line)) {
      const singleTex = /^\s*\$\$(.+)\$\$\s*$/.exec(line)?.[1]?.trim() ?? '';
      if (singleTex) {
        flushStrip();
        blocks.push(<MathFormula key={`${keyBase}-dmath-${index}`} tex={singleTex} display />);
        index += 1;
        continue;
      }
    }

    if (/^\s*\$\$\s*$/.test(line)) {
      flushStrip();
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*\$\$\s*$/.test(lines[index] ?? '')) { body.push(lines[index] ?? ''); index += 1; }
      if (index < lines.length) index += 1;
      const blockTex = body.join(' ').trim();
      if (blockTex) blocks.push(<MathFormula key={`${keyBase}-dmathb-${index}`} tex={blockTex} display />);
      continue;
    }

    const fence = /^(\s*)```(\S*)\s*$/.exec(line);
    if (fence) {
      flushStrip();
      const indent = fence[1]?.length ?? 0;
      const language = fence[2] ?? '';
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index] ?? '')) {
        const rawCodeLine = lines[index] ?? '';
        body.push(indent > 0 && rawCodeLine.startsWith(' '.repeat(indent)) ? rawCodeLine.slice(indent) : rawCodeLine);
        index += 1;
      }
      if (index < lines.length) index += 1;
      const exactCode = extractExactCodeBlockSource(body);
      blocks.push(
        <div className="md-fence" data-code-lang={language || 'plain'} key={`${keyBase}-fence-${index}`}>
          <div className="md-fence-head">
            {language ? <div className="md-fence-lang">{language}</div> : <span />}
            <MarkdownCopyButton text={exactCode} kind="code" />
          </div>
          <pre><code>{renderHighlightedCodeLines(body, language, `${keyBase}-fence-${index}`)}</code></pre>
        </div>,
      );
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      flushStrip();
      const level = (heading[1] ?? '#').length;
      blocks.push(<div className={`md-heading md-h${level}`} key={`${keyBase}-h-${index}`}>{inlineText(heading[2] ?? '', `${keyBase}-h-${index}`, onOpenFile, 0, mediaCtx)}</div>);
      index += 1;
      continue;
    }

    if (/^\s*(---|\*\*\*)\s*$/.test(line)) {
      flushStrip();
      blocks.push(<hr key={`${keyBase}-hr-${index}`} />);
      index += 1;
      continue;
    }

    if (isTableStart(lines, index)) {
      flushStrip();
      const header = splitTableRow(line);
      const alignments = parseTableAlignments(lines[index + 1] ?? '');
      const colCount = header.length;
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length) {
        const candidate = lines[index] ?? '';
        if (!candidate.trim() || !candidate.includes('|') || startsNonTableBlock(candidate)) break;
        const cells = splitTableRow(candidate);
        while (cells.length < colCount) cells.push('');
        rows.push(cells.slice(0, colCount));
        index += 1;
      }
      blocks.push(
        <div className="md-table-wrap" key={`${keyBase}-table-${index}`}>
          <table className="md-table">
            <thead>
              <tr>
                {header.map((cell, cellIndex) => {
                  const align = alignments[cellIndex] ?? 'left';
                  return <th key={`${keyBase}-th-${cellIndex}`} style={align !== 'left' ? { textAlign: align } : undefined}>{inlineText(cell, `${keyBase}-th-${index}-${cellIndex}`, onOpenFile, 0, mediaCtx)}</th>;
                })}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={`${keyBase}-tr-${rowIndex}`}>
                  {row.map((cell, cellIndex) => {
                    const align = alignments[cellIndex] ?? 'left';
                    return <td key={`${keyBase}-td-${rowIndex}-${cellIndex}`} style={align !== 'left' ? { textAlign: align } : undefined}>{inlineText(cell, `${keyBase}-td-${index}-${rowIndex}-${cellIndex}`, onOpenFile, 0, mediaCtx)}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    const unordered = /^\s*[-*+]\s+(.+)$/.exec(line);
    const ordered = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (unordered || ordered) {
      const items: string[] = [];
      const orderedList = Boolean(ordered);
      while (index < lines.length) {
        const candidate = lines[index] ?? '';
        const item = orderedList ? /^\s*\d+\.\s+(.+)$/.exec(candidate) : /^\s*[-*+]\s+(.+)$/.exec(candidate);
        if (!item) break;
        items.push(item[1] ?? '');
        index += 1;
      }
      const listRefs = mediaCtx.lookup ? items.map((item) => extractSoleMediaRefs(item, mediaCtx.lookup)) : null;
      if (listRefs && listRefs.length > 0 && listRefs.every((entry) => entry !== null)) {
        for (const group of listRefs) pendingStrip.push(...group!);
        continue;
      }
      flushStrip();
      const listItems = items.map((item, itemIndex) => (
        <li key={`${keyBase}-li-${index}-${itemIndex}`}>{inlineText(item, `${keyBase}-li-${index}-${itemIndex}`, onOpenFile, 0, mediaCtx)}</li>
      ));
      blocks.push(orderedList ? <ol key={`${keyBase}-list-${index}`}>{listItems}</ol> : <ul key={`${keyBase}-list-${index}`}>{listItems}</ul>);
      continue;
    }

    if (/^>\s?/.test(line)) {
      flushStrip();
      const rawQuoteLines: string[] = [];
      const quote: string[] = [];
      while (index < lines.length && /^>\s?/.test(lines[index] ?? '')) {
        const rawLine = lines[index] ?? '';
        rawQuoteLines.push(rawLine);
        quote.push(rawLine.replace(/^>\s?/, ''));
        index += 1;
      }
      const cleanQuoteCopy = stripMarkdownQuotePrefixes(rawQuoteLines.join('\n'));
      blocks.push(
        <div className="md-blockquote-wrap" key={`${keyBase}-quote-${index}`}>
          <blockquote>{inlineText(quote.join(' '), `${keyBase}-quote-${index}`, onOpenFile, 0, mediaCtx)}</blockquote>
          <MarkdownCopyButton text={cleanQuoteCopy} kind="quote" />
        </div>,
      );
      continue;
    }

    const paragraph: string[] = [line.trim()];
    index += 1;
    while (index < lines.length) {
      const candidate = lines[index] ?? '';
      if (!candidate.trim() || startsBlock(lines, index)) break;
      paragraph.push(candidate.trim());
      index += 1;
    }
    const paragraphRefs = mediaCtx.lookup ? extractSoleMediaRefs(paragraph.join(' '), mediaCtx.lookup) : null;
    if (paragraphRefs) {
      pendingStrip.push(...paragraphRefs);
      continue;
    }
    flushStrip();
    const paragraphKey = `${keyBase}-p-${index}`;
    blocks.push(
      <p key={paragraphKey}>
        {paragraph.map((part, partIndex) => (
          <Fragment key={`${paragraphKey}-${partIndex}`}>
            {partIndex > 0 ? ' ' : null}
            {inlineText(part, `${paragraphKey}-${partIndex}`, onOpenFile, 0, mediaCtx)}
          </Fragment>
        ))}
      </p>,
    );
  }
  flushStrip();

  return <div className="md">{blocks}</div>;
}

export const Markdown = memo(function Markdown({
  source,
  onOpenFile,
  media,
  onOpenMediaIndex,
}: {
  source: string;
  onOpenFile?: (path: string) => void;
  media?: readonly MediaRef[];
  onOpenMediaIndex?: (index: number) => void;
}) {
  const mediaOptions = useMemo<MarkdownMediaOptions | undefined>(
    () => (media && media.length > 0 ? { media, onOpenMediaIndex } : undefined),
    [media, onOpenMediaIndex],
  );
  return useMemo(
    () => renderMarkdown(source, 'md', onOpenFile, mediaOptions),
    [source, onOpenFile, mediaOptions],
  );
});
