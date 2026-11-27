import { Fragment, type ReactNode } from 'react';

const SAFE_LINK = /^(https?:\/\/|mailto:|\/|#)/i;
const LOCAL_FILE =
  /^(?:[A-Za-z]:[\\/]|\/(?:home|homes|tmp|root|Users|mnt|opt|var|srv|Volumes)\/|~\/)/;

function localPathOf(url: string): string | null {
  const raw = url
    .replace(/^sandbox:/i, '')
    .replace(/^file:\/\//i, '')
    .replace(/:\d+(?:-\d+)?$/, '')
    .replace(/#L\d+$/, '');
  return LOCAL_FILE.test(raw) ? raw : null;
}

function inlineText(
  text: string,
  keyBase: string,
  onOpenFile?: (path: string) => void,
): ReactNode[] {
  const tokenPattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\s]+\))/g;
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
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (link && SAFE_LINK.test(link[2] ?? '')) {
        const filePath = onOpenFile ? localPathOf(link[2] ?? '') : null;
        if (filePath) {
          nodes.push(
            <button
              type="button"
              className="md-file-link"
              key={key}
              onClick={() => onOpenFile?.(filePath)}
            >
              {link[1]}
            </button>,
          );
        } else {
          nodes.push(
            <a key={key} href={link[2]} target="_blank" rel="noreferrer noopener">
              {link[1]}
            </a>,
          );
        }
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
        <div className="md-fence" key={`${keyBase}-fence-${index}`}>
          {language ? <div className="md-fence-lang">{language}</div> : null}
          <pre><code>{body.join('\n')}</code></pre>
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
