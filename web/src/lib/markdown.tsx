import { Fragment, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Check, FileText } from 'lucide-react';
import { desktopBridge } from './desktop';
import type { CodeWhitespaceMode } from './prefs';
import type { MediaRef } from './api';
import { MediaLightbox } from '../components/MediaLightbox';
import { MarkdownCopyButton } from '../components/markdown/MarkdownCopyButton';
import { extractExactCodeBlockSource, stripMarkdownQuotePrefixes } from './copyFidelity';
import { MathFormula } from '../components/MathFormula';
import { tokenizeInlineMath } from './mathRender';
import { isSandboxSchemeUrl, resolveSandboxFileLink } from './sandboxLinks';

const SAFE_LINK = /^(https?:\/\/|mailto:|\/|#)/i;
const SAFE_IMAGE = /^(https?:\/\/|\/)/i;
const UNSAFE_SCHEME = /^(?:javascript|vbscript|data):/i;
const LOCAL_FILE =
  /^(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/][^\\/\s]+|\/(?:home|homes|tmp|root|Users|mnt|opt|var|srv|Volumes|etc|workspace)\/|~[\\/])/;

const CODE_TOKEN_RE =
  /(\/\/.*$|#.*$|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:export|import|from|async|await|function|const|let|var|class|interface|type|return|if|else|for|while|switch|case|break|def|lambda|with|as|pass|yield|pub|fn|struct|enum|impl|match|mut|None|True|False|true|false|null|undefined)\b|\b(?:Promise|Record|string|number|boolean|void|int|float|str|bool|dict|list|Result|Option|Vec|String)\b|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*(?=\s*\()|(?:===|!==|=>|->|>=|<=|\?\?|\|\||&&))/;

const CONTROL_KEYWORDS = new Set([
  'return', 'if', 'else', 'for', 'while', 'switch', 'case', 'break',
  'import', 'export', 'from', 'await', 'yield', 'with', 'as', 'match', 'pass',
]);

const TYPE_KEYWORDS = new Set([
  'Promise', 'Record', 'string', 'number', 'boolean', 'void',
  'int', 'float', 'str', 'bool', 'dict', 'list', 'Result', 'Option', 'Vec', 'String',
]);

function renderWhitespaceChunk(text: string, mode: CodeWhitespaceMode, keyBase: string): ReactNode {
  if (mode === 'none' || (!text.includes(' ') && !text.includes('\t'))) return text;
  const nodes: ReactNode[] = [];
  const markerClass =
    mode === 'selection' ? 'code-ws-marker code-ws-marker--selection' : 'code-ws-marker';
  let buffer = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t') {
      if (buffer) {
        nodes.push(buffer);
        buffer = '';
      }
      nodes.push(
        <span className={markerClass} key={`${keyBase}-ws-${i}`}>
          {ch === '\t' ? '→\t' : '·'}
        </span>,
      );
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

function LocalFilePill({
  label,
  filePath,
  onOpenFile,
}: {
  label: string;
  filePath: string;
  onOpenFile?: (path: string) => void;
}) {
  const [copied, setCopied] = useState(false);

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    const forceCopy = event.altKey || event.shiftKey || !onOpenFile;
    if (!forceCopy && onOpenFile) {
      onOpenFile(filePath);
      return;
    }
    void Promise.resolve(desktopBridge.copyText(filePath))
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      })
      .catch(() => {
        setCopied(false);
      });
  };

  return (
    <button
      type="button"
      className={`md-file-link md-file-pill${copied ? ' is-copied' : ''}`}
      data-local-path={filePath}
      title={filePath}
      onClick={handleClick}
    >
      {copied ? (
        <Check size={12} aria-hidden="true" className="md-file-pill__icon" />
      ) : (
        <FileText size={12} aria-hidden="true" className="md-file-pill__icon" />
      )}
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
      <button
        type="button"
        className="md-image"
        aria-label={alt}
        title={alt}
        ref={trigger}
        data-md-image={src}
        onClick={() => setOpen(true)}
      >
        {failed ? (
          <span className="md-image__missing">{alt}</span>
        ) : (
          <img
            src={src}
            alt={alt}
            loading="lazy"
            decoding="async"
            onError={() => setFailed(true)}
          />
        )}
      </button>
      {open ? (
        <MediaLightbox
          media={[entry]}
          onClose={() => {
            setOpen(false);
            trigger.current?.focus();
          }}
        />
      ) : null}
    </>
  );
}

const BARE_LOCAL_PATH_RE =
  /((?:file:\/\/\/?|sandbox:\/\/\/?)?(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/][^\\/\s]+|\/(?:home|homes|tmp|root|Users|mnt|opt|var|srv|Volumes)\/|~[\\/])[^\s<>()'"`\]]+)/g;

function renderPlainTextWithMathAndPaths(
  text: string,
  keyBase: string,
  onOpenFile?: (path: string) => void,
): ReactNode[] {
  const segments = tokenizeInlineMath(text);
  const out: ReactNode[] = [];
  segments.forEach((segment, segIdx) => {
    if (segment.kind === 'math') {
      out.push(
        <MathFormula
          key={`${keyBase}-math-${segIdx}`}
          tex={segment.tex}
          display={segment.display}
        />,
      );
      return;
    }
    const chunk = segment.value;
    let cursor = 0;
    let match: RegExpExecArray | null;
    BARE_LOCAL_PATH_RE.lastIndex = 0;
    while ((match = BARE_LOCAL_PATH_RE.exec(chunk)) !== null) {
      const rawMatched = match[1] ?? match[0];
      const hasValidBoundary =
        match.index === 0 || /[\s(>'"：:，,（\[]/.test(chunk[match.index - 1] ?? '');
      if (!hasValidBoundary) continue;
      if (match.index > cursor) {
        out.push(chunk.slice(cursor, match.index));
      }
      const trimmed = rawMatched.replace(/[.,;:!?。，；！？、]+$/, '');
      const trailing = rawMatched.slice(trimmed.length);
      const parsedPath = localPathOf(trimmed);
      if (parsedPath && parsedPath.length > 3) {
        const base = parsedPath.replace(/\\/g, '/').split('/').filter(Boolean).pop() || parsedPath;
        out.push(
          <LocalFilePill
            key={`${keyBase}-bare-${segIdx}-${match.index}`}
            label={base}
            filePath={parsedPath}
            onOpenFile={onOpenFile}
          />,
        );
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

function renderPlainTextWithBarePaths(
  text: string,
  keyBase: string,
  onOpenFile?: (path: string) => void,
): ReactNode[] {
  return renderPlainTextWithMathAndPaths(text, keyBase, onOpenFile);
}

const MAX_INLINE_DEPTH = 3;

function inlineText(
  text: string,
  keyBase: string,
  onOpenFile?: (path: string) => void,
  depth = 0,
): ReactNode[] {
  if (!text) return [];
  if (depth >= MAX_INLINE_DEPTH) return [text];

  const tokenPattern =
    /(`[^`\n]+`|\*\*\*(?:[^*\n]|\*(?!\*\*))+?\*\*\*|\*\*(?:[^*\n]|\*(?!\*))+?\*\*|\*[^*\n]+?\*|!?\[[^\]\n]+\]\((?:<[^>\n]+>|[^)\s]+)\))/g;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenPattern.exec(text)) !== null) {
    if (match.index > cursor) {
      nodes.push(...renderPlainTextWithBarePaths(text.slice(cursor, match.index), `${keyBase}-t-${match.index}`, onOpenFile));
    }

    const token = match[0];
    const key = `${keyBase}-${match.index}`;

    if (token.startsWith('`')) {
      const codeInner = token.slice(1, -1);
      const codeFilePath = localPathOf(codeInner);
      if (codeFilePath && !/\s/.test(codeFilePath) && codeFilePath.length > 3) {
        const base = codeFilePath.replace(/\\/g, '/').split('/').filter(Boolean).pop() || codeInner;
        nodes.push(
          <LocalFilePill
            key={key}
            label={base}
            filePath={codeFilePath}
            onOpenFile={onOpenFile}
          />,
        );
      } else {
        nodes.push(<code className="md-code" key={key}>{codeInner}</code>);
      }
    } else if (token.startsWith('***')) {
      const inner = token.slice(3, -3);
      nodes.push(
        <strong key={key}>
          <em>{inlineText(inner, `${key}-bi`, onOpenFile, depth + 1)}</em>
        </strong>,
      );
    } else if (token.startsWith('**')) {
      const inner = token.slice(2, -2);
      nodes.push(
        <strong key={key}>
          {inlineText(inner, `${key}-b`, onOpenFile, depth + 1)}
        </strong>,
      );
    } else if (token.startsWith('*')) {
      const inner = token.slice(1, -1);
      nodes.push(
        <em key={key}>
          {inlineText(inner, `${key}-i`, onOpenFile, depth + 1)}
        </em>,
      );
    } else {
      const isImage = token.startsWith('!');
      const link = /^!?\[([^\]]+)\]\((?:<([^>\n]+)>|([^)\n]+))\)$/.exec(token);
      const linkLabel = link?.[1] ?? '';
      const rawHref = (link?.[2] ?? link?.[3] ?? '').trim();
      const filePath = rawHref ? localPathOf(rawHref) : null;
      if (link && isImage && rawHref && SAFE_IMAGE.test(rawHref)) {
        nodes.push(
          <MarkdownImage
            key={key}
            src={rawHref}
            label={linkLabel.replace(/[*_`]/g, '').trim()}
          />,
        );
      } else if (link && filePath) {
        const cleanLabel = /^`([^`\n]+)`$/.exec(linkLabel)?.[1] ?? linkLabel;
        const baseFallback = filePath.replace(/\\/g, '/').split('/').filter(Boolean).pop() || filePath;
        nodes.push(
          <LocalFilePill
            key={key}
            label={cleanLabel || baseFallback}
            filePath={filePath}
            onOpenFile={onOpenFile}
          />,
        );
      } else if (!isImage && link && rawHref && !UNSAFE_SCHEME.test(rawHref) && SAFE_LINK.test(rawHref)) {
        nodes.push(
          <a key={key} href={rawHref} target="_blank" rel="noreferrer noopener">
            {inlineText(linkLabel, `${key}-a`, onOpenFile, depth + 1)}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    }

    cursor = match.index + token.length;
  }

  if (cursor < text.length) {
    nodes.push(...renderPlainTextWithBarePaths(text.slice(cursor), `${keyBase}-tail`, onOpenFile));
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
): ReactNode {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? '';

    if (!line.trim()) {
      index += 1;
      continue;
    }

    if (/^\s*\$\$(.+)\$\$\s*$/.test(line)) {
      const singleTex = /^\s*\$\$(.+)\$\$\s*$/.exec(line)?.[1]?.trim() ?? '';
      if (singleTex) {
        blocks.push(<MathFormula key={`${keyBase}-dmath-${index}`} tex={singleTex} display />);
        index += 1;
        continue;
      }
    }

    if (/^\s*\$\$\s*$/.test(line)) {
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*\$\$\s*$/.test(lines[index] ?? '')) {
        body.push(lines[index] ?? '');
        index += 1;
      }
      if (index < lines.length) index += 1;
      const blockTex = body.join(' ').trim();
      if (blockTex) {
        blocks.push(<MathFormula key={`${keyBase}-dmathb-${index}`} tex={blockTex} display />);
      }
      continue;
    }

    const fence = /^(\s*)```(\S*)\s*$/.exec(line);
    if (fence) {
      const indent = fence[1]?.length ?? 0;
      const language = fence[2] ?? '';
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index] ?? '')) {
        const rawCodeLine = lines[index] ?? '';
        body.push(
          indent > 0 && rawCodeLine.startsWith(' '.repeat(indent))
            ? rawCodeLine.slice(indent)
            : rawCodeLine,
        );
        index += 1;
      }
      if (index < lines.length) index += 1;
      const exactCode = extractExactCodeBlockSource(body);
      blocks.push(
        <div
          className="md-fence"
          data-code-lang={language || 'plain'}
          key={`${keyBase}-fence-${index}`}
        >
          <div className="md-fence-head">
            {language ? <div className="md-fence-lang">{language}</div> : <span />}
            <MarkdownCopyButton text={exactCode} kind="code" />
          </div>
          <pre>
            <code>{renderHighlightedCodeLines(body, language, `${keyBase}-fence-${index}`)}</code>
          </pre>
        </div>,
      );
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      const level = (heading[1] ?? '#').length;
      blocks.push(
        <div className={`md-heading md-h${level}`} key={`${keyBase}-h-${index}`}>
          {inlineText(heading[2] ?? '', `${keyBase}-h-${index}`, onOpenFile)}
        </div>,
      );
      index += 1;
      continue;
    }

    if (/^\s*(---|\*\*\*)\s*$/.test(line)) {
      blocks.push(<hr key={`${keyBase}-hr-${index}`} />);
      index += 1;
      continue;
    }

    if (isTableStart(lines, index)) {
      const header = splitTableRow(line);
      const alignments = parseTableAlignments(lines[index + 1] ?? '');
      const colCount = header.length;
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length) {
        const candidate = lines[index] ?? '';
        if (!candidate.trim() || !candidate.includes('|') || startsNonTableBlock(candidate)) {
          break;
        }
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
                  return (
                    <th
                      key={`${keyBase}-th-${cellIndex}`}
                      style={align !== 'left' ? { textAlign: align } : undefined}
                    >
                      {inlineText(cell, `${keyBase}-th-${index}-${cellIndex}`, onOpenFile)}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={`${keyBase}-tr-${rowIndex}`}>
                  {row.map((cell, cellIndex) => {
                    const align = alignments[cellIndex] ?? 'left';
                    return (
                      <td
                        key={`${keyBase}-td-${rowIndex}-${cellIndex}`}
                        style={align !== 'left' ? { textAlign: align } : undefined}
                      >
                        {inlineText(
                          cell,
                          `${keyBase}-td-${index}-${rowIndex}-${cellIndex}`,
                          onOpenFile,
                        )}
                      </td>
                    );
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
        const item = orderedList
          ? /^\s*\d+\.\s+(.+)$/.exec(candidate)
          : /^\s*[-*+]\s+(.+)$/.exec(candidate);
        if (!item) break;
        items.push(item[1] ?? '');
        index += 1;
      }
      const listItems = items.map((item, itemIndex) => (
        <li key={`${keyBase}-li-${index}-${itemIndex}`}>
          {inlineText(item, `${keyBase}-li-${index}-${itemIndex}`, onOpenFile)}
        </li>
      ));
      blocks.push(
        orderedList
          ? <ol key={`${keyBase}-list-${index}`}>{listItems}</ol>
          : <ul key={`${keyBase}-list-${index}`}>{listItems}</ul>,
      );
      continue;
    }

    if (/^>\s?/.test(line)) {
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
          <blockquote>
            {inlineText(quote.join(' '), `${keyBase}-quote-${index}`, onOpenFile)}
          </blockquote>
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
    const paragraphKey = `${keyBase}-p-${index}`;
    blocks.push(
      <p key={paragraphKey}>
        {paragraph.map((part, partIndex) => (
          <Fragment key={`${paragraphKey}-${partIndex}`}>
            {partIndex > 0 ? ' ' : null}
            {inlineText(part, `${paragraphKey}-${partIndex}`, onOpenFile)}
          </Fragment>
        ))}
      </p>,
    );
  }

  return <div className="md">{blocks}</div>;
}

export function Markdown({
  source,
  onOpenFile,
}: {
  source: string;
  onOpenFile?: (path: string) => void;
}) {
  return renderMarkdown(source, 'md', onOpenFile);
}
