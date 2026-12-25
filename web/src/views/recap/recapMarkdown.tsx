import type { ReactNode } from 'react';

export interface ParsedRecapSessionLink {
  identityKey: string;
  provider: string;
  hostId: string;
  nativeId: string;
  sessionId: string;
}

const SAFE_IDENTITY_KEY_RE = /^[a-z0-9-]+:[^\s()<>]+:[^\s()<>]+$/i;
const INLINE_TOKEN_RE = /(`[^`]+`|\[[^\]]+\]\([^)\s]+\)|\*\*[^*]+\*\*)/g;

/** Validate and decode a `sovrel://session/<identityKey>` deep link into host/session IDs. */
export function parseRecapSessionLink(rawUrl: string): ParsedRecapSessionLink | null {
  const trimmed = rawUrl.trim();
  const prefix = 'sovrel://session/';
  if (!trimmed.startsWith(prefix)) return null;
  const identityKey = trimmed.slice(prefix.length);
  if (!identityKey || identityKey.length > 512) return null;
  if (/[\u0000-\u001f\u007f]/.test(identityKey)) return null;
  if (!SAFE_IDENTITY_KEY_RE.test(identityKey)) return null;

  const firstColon = identityKey.indexOf(':');
  const secondColon = identityKey.indexOf(':', firstColon + 1);
  if (firstColon <= 0 || secondColon <= firstColon + 1) return null;
  const provider = identityKey.slice(0, firstColon).toLowerCase();
  const rawHost = identityKey.slice(firstColon + 1, secondColon);
  const rawNative = identityKey.slice(secondColon + 1);
  try {
    const hostId = decodeURIComponent(rawHost);
    const nativeId = decodeURIComponent(rawNative);
    if (!hostId || !nativeId) return null;
    const sessionId =
      provider === 'agy' && !nativeId.startsWith('agy:')
        ? `agy:${nativeId}`
        : provider === 'claude-code' && !nativeId.startsWith('claude:')
          ? `claude:${nativeId}`
          : provider === 'direct-model' && !nativeId.startsWith('dm:')
            ? `dm:${nativeId}`
            : nativeId;
    return { identityKey, provider, hostId, nativeId, sessionId };
  } catch {
    return null;
  }
}

function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function renderInline(
  text: string,
  keyPrefix: string,
  onOpenSessionLink: (link: ParsedRecapSessionLink) => void,
  jumpTitle: (label: string) => string,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let tokenIdx = 0;
  INLINE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    if (match.index > cursor) {
      nodes.push(text.slice(cursor, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-t-${tokenIdx}`;
    tokenIdx += 1;

    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(<code key={key}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('[')) {
      const split = token.indexOf('](');
      const label = split > 0 ? token.slice(1, split) : token;
      const url = split > 0 ? token.slice(split + 2, -1) : '';
      const sessionLink = parseRecapSessionLink(url);
      if (sessionLink) {
        nodes.push(
          <button
            key={key}
            type="button"
            className="recap-session-link"
            data-recap-session-link={sessionLink.identityKey}
            data-recap-host-id={sessionLink.hostId}
            data-recap-session-id={sessionLink.sessionId}
            title={jumpTitle(label)}
            onClick={() => onOpenSessionLink(sessionLink)}
          >
            {label}
          </button>,
        );
      } else if (isSafeExternalUrl(url)) {
        nodes.push(
          <a key={key} href={url.trim()} target="_blank" rel="noopener noreferrer">
            {label}
          </a>,
        );
      } else {
        nodes.push(label);
      }
    } else {
      nodes.push(token);
    }
    cursor = match.index + token.length;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

export interface RecapMarkdownProps {
  source: string;
  onOpenSessionLink: (link: ParsedRecapSessionLink) => void;
  jumpTitle: (label: string) => string;
}

/** Safe dependency-free Markdown renderer supporting validated sovrel://session/ deep links. */
export function RecapMarkdown({ source, onOpenSessionLink, jumpTitle }: RecapMarkdownProps) {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      i += 1;
      continue;
    }

    if (/^```/.test(line.trim())) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```/.test((lines[i] ?? '').trim())) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <pre key={`code-${i}`}>
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const content = renderInline(heading[2]!, `h-${i}`, onOpenSessionLink, jumpTitle);
      if (level === 1) blocks.push(<h1 key={`h-${i}`}>{content}</h1>);
      else if (level === 2) blocks.push(<h2 key={`h-${i}`}>{content}</h2>);
      else blocks.push(<h3 key={`h-${i}`}>{content}</h3>);
      i += 1;
      continue;
    }

    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\.\s+/.test(line);
      const items: ReactNode[] = [];
      while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i] ?? '')) {
        const text = (lines[i] ?? '').replace(/^\s*([-*+]|\d+\.)\s+/, '');
        items.push(<li key={`li-${i}`}>{renderInline(text, `li-${i}`, onOpenSessionLink, jumpTitle)}</li>);
        i += 1;
      }
      blocks.push(ordered ? <ol key={`ol-${i}`}>{items}</ol> : <ul key={`ul-${i}`}>{items}</ul>);
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i] ?? '')) {
        quoteLines.push((lines[i] ?? '').replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote key={`q-${i}`}>
          {renderInline(quoteLines.join(' '), `q-${i}`, onOpenSessionLink, jumpTitle)}
        </blockquote>,
      );
      continue;
    }

    if (/^\s*(---|\*\*\*)\s*$/.test(line)) {
      blocks.push(<hr key={`hr-${i}`} />);
      i += 1;
      continue;
    }

    const paraLines: string[] = [line];
    i += 1;
    while (
      i < lines.length &&
      (lines[i] ?? '').trim() &&
      !/^(#{1,3}\s|```|>|\s*[-*+]\s|\s*\d+\.\s|\s*(?:---|\*\*\*)\s*$)/.test(lines[i] ?? '')
    ) {
      paraLines.push(lines[i] ?? '');
      i += 1;
    }
    blocks.push(
      <p key={`p-${i}`}>
        {renderInline(paraLines.join(' '), `p-${i}`, onOpenSessionLink, jumpTitle)}
      </p>,
    );
  }

  return <div className="recap-markdown" data-recap-markdown="true">{blocks}</div>;
}
