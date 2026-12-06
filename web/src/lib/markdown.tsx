import { Fragment, useState, type MouseEvent, type ReactNode } from 'react';
import { Check, FileText } from 'lucide-react';
import { desktopBridge } from './desktop';
import type { CodeWhitespaceMode } from './prefs';

const SAFE_LINK = /^(https?:\/\/|mailto:|\/|#)/i;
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

export function localPathOf(url: string): string | null {
  let raw = url.trim();
  if (raw.startsWith('<') && raw.endsWith('>')) {
    raw = raw.slice(1, -1).trim();
  }
  if (!raw || UNSAFE_SCHEME.test(raw)) return null;
  if (/^sandbox:/i.test(raw)) {
    raw = raw.replace(/^sandbox:/i, '');
  } else if (/^file:\/\//i.test(raw)) {
    raw = raw.replace(/^file:\/\//i, '');
    if (/^\/[A-Za-z]:[\\/]/.test(raw)) {
      raw = raw.slice(1);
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

function inlineText(
  text: string,
  keyBase: string,
  onOpenFile?: (path: string) => void,
): ReactNode[] {
  const tokenPattern =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\((?:<[^>\n]+>|[^)\s]+)\))/g;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenPattern.exec(text)) !== null) {
    if (match.index > cursor) {
      nodes.push(text.slice(cursor, match.index));
    }

    const token = match[0];
    const key = `${keyBase}-${match.index}`;

    if (token.startsWith('`')) {
      nodes.push(<code className="md-code" key={key}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('**')) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('*')) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    } else {
      const link = /^\[([^\]]+)\]\((?:<([^>\n]+)>|([^)\n]+))\)$/.exec(token);
      const linkLabel = link?.[1] ?? '';
      const rawHref = (link?.[2] ?? link?.[3] ?? '').trim();
      const filePath = rawHref ? localPathOf(rawHref) : null;
      if (link && filePath) {
        nodes.push(
          <LocalFilePill
            key={key}
            label={linkLabel}
            filePath={filePath}
            onOpenFile={onOpenFile}
          />,
        );
      } else if (link && rawHref && !UNSAFE_SCHEME.test(rawHref) && SAFE_LINK.test(rawHref)) {
        nodes.push(
          <a key={key} href={rawHref} target="_blank" rel="noreferrer noopener">
            {linkLabel}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    }

    cursor = match.index + token.length;
  }

  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }

  return nodes;
}

function splitTableRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|')) row = row.slice(0, -1);
  return row.split('|').map((cell) => cell.trim());
}

function isTableDivider(line: string): boolean {
  return /^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes('-');
}

function startsBlock(line: string): boolean {
  return (
    /^```/.test(line) ||
    /^#{1,4}\s/.test(line) ||
    /^\s*[-*+]\s/.test(line) ||
    /^\s*\d+\.\s/.test(line) ||
    /^>\s?/.test(line) ||
    /^\s*(---|\*\*\*)\s*$/.test(line) ||
    (line.includes('|') && isTableDivider(line))
  );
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

    const fence = /^```(\S*)\s*$/.exec(line);
    if (fence) {
      const language = fence[1] ?? '';
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !/^```\s*$/.test(lines[index] ?? '')) {
        body.push(lines[index] ?? '');
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push(
        <div
          className="md-fence"
          data-code-lang={language || 'plain'}
          key={`${keyBase}-fence-${index}`}
        >
          {language ? <div className="md-fence-lang">{language}</div> : null}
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

    if (line.includes('|') && isTableDivider(lines[index + 1] ?? '')) {
      const header = splitTableRow(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && (lines[index] ?? '').includes('|')) {
        rows.push(splitTableRow(lines[index] ?? ''));
        index += 1;
      }
      blocks.push(
        <div className="md-table-wrap" key={`${keyBase}-table-${index}`}>
          <table className="md-table">
            <thead>
              <tr>
                {header.map((cell, cellIndex) => (
                  <th key={`${keyBase}-th-${cellIndex}`}>
                    {inlineText(cell, `${keyBase}-th-${index}-${cellIndex}`, onOpenFile)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={`${keyBase}-tr-${rowIndex}`}>
                  {row.map((cell, cellIndex) => (
                    <td key={`${keyBase}-td-${rowIndex}-${cellIndex}`}>
                      {inlineText(
                        cell,
                        `${keyBase}-td-${index}-${rowIndex}-${cellIndex}`,
                        onOpenFile,
                      )}
                    </td>
                  ))}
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
      const quote: string[] = [];
      while (index < lines.length && /^>\s?/.test(lines[index] ?? '')) {
        quote.push((lines[index] ?? '').replace(/^>\s?/, ''));
        index += 1;
      }
      blocks.push(
        <blockquote key={`${keyBase}-quote-${index}`}>
          {inlineText(quote.join(' '), `${keyBase}-quote-${index}`, onOpenFile)}
        </blockquote>,
      );
      continue;
    }

    const paragraph: string[] = [line.trim()];
    index += 1;
    while (index < lines.length) {
      const candidate = lines[index] ?? '';
      if (!candidate.trim() || startsBlock(candidate)) break;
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
