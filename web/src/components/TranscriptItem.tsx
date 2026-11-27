import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ChevronRight,
  Copy,
  Download,
  FileDiff,
  Image as ImageIcon,
  Maximize2,
  Music,
  Terminal,
  Video,
  Wrench,
} from 'lucide-react';
import type { ApprovalDecision, ApprovalEvent, Item, MediaRef } from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import {
  asRecord,
  basename,
  clampText,
  formatBytes,
  readNumber,
  readString,
  serializeUnknown,
} from '../lib/format';
import { Markdown } from '../lib/markdown';
import type { TranscriptStore } from '../lib/transcriptStore';
import { IconButton, Spinner } from './ui';

function normalizeType(type: string): string {
  return type.toLowerCase().replace(/[_\s-]/g, '');
}

export function TranscriptItem({
  id,
  store,
  onOpenFile,
  onOpenMedia,
}: {
  id: string;
  store: TranscriptStore;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
}) {
  const [item, setItem] = useState<Item | null>(store.getItem(id) ?? null);

  useEffect(() => {
    const unsubscribe = store.subscribeItem(id, (next) => setItem(next));
    setItem(store.getItem(id) ?? null);
    return unsubscribe;
  }, [id, store]);

  if (!item) return null;
  return <ItemBody item={item} onOpenFile={onOpenFile} onOpenMedia={onOpenMedia} />;
}

function ItemBody({
  item,
  onOpenFile,
  onOpenMedia,
}: {
  item: Item;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
}) {
  const type = normalizeType(item.type);
  switch (type) {
    case 'usermessage':
      return <UserMessage item={item} onOpenFile={onOpenFile} onOpenMedia={onOpenMedia} />;
    case 'agentmessage':
      return <AgentMessage item={item} onOpenFile={onOpenFile} onOpenMedia={onOpenMedia} />;
    case 'reasoning':
      return <ReasoningItem item={item} />;
    case 'commandexecution':
      return <CommandItem item={item} />;
    case 'filechange':
      return <FileChangeItem item={item} />;
    case 'mcptoolcall':
      return <McpItem item={item} />;
    case 'image':
    case 'video':
    case 'audio':
    case 'media':
      return <MediaItem item={item} onOpenMedia={onOpenMedia} />;
    case 'error':
      return <ErrorItem item={item} />;
    default:
      return <GenericItem item={item} />;
  }
}

function UserMessage({
  item,
  onOpenFile,
  onOpenMedia,
}: {
  item: Item;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
}) {
  return (
    <div className="item-row item-row--user">
      <div className="user-message">
        <div className="item-author">You</div>
        <div className="user-content">
          {item.text ? (
            <Markdown source={item.text} onOpenFile={onOpenFile} />
          ) : (
            <span className="muted">Empty message</span>
          )}
          <MediaGallery media={collectMedia(item)} onOpen={onOpenMedia} />
        </div>
      </div>
    </div>
  );
}

function AgentMessage({
  item,
  onOpenFile,
  onOpenMedia,
}: {
  item: Item;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
}) {
  const text = item.text ?? '';
  const media = collectMedia(item);
  return (
    <div className="item-row item-row--agent" data-item-id={item.id}>
      {text ? <Markdown source={text} onOpenFile={onOpenFile} /> : <span className="muted">Working</span>}
      <MediaGallery media={media} onOpen={onOpenMedia} />
    </div>
  );
}

function joinTextEntries(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.filter((entry) => typeof entry === 'string').join('\n');
}

function reasoningText(item: Item): string {
  const raw = asRecord(item.raw);
  const summary =
    joinTextEntries(raw?.summary) ||
    joinTextEntries(raw?.summary_text) ||
    readString(raw, 'summary') ||
    readString(raw, 'summary_text');
  return summary || item.text || readString(raw, 'text') || '';
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).find((line) => line.trim())?.trim() ?? '';
}

function ReasoningItem({ item }: { item: Item }) {
  const text = reasoningText(item);
  const summary = firstLine(text);
  const hasSummary = summary !== '' && summary.toLowerCase() !== 'reasoning';
  return (
    <details className="item-row item-row--detail reasoning">
      <summary>
        <ChevronRight size={13} aria-hidden="true" className="summary-chevron" />
        <span className="detail-label">Reasoning</span>
        {hasSummary ? <span className="detail-summary">{clampText(summary, 140)}</span> : null}
      </summary>
      <div className="detail-body">
        {text ? (
          <pre className="reasoning-text">{text}</pre>
        ) : (
          <div className="detail-empty">No reasoning detail</div>
        )}
      </div>
    </details>
  );
}

const SHELL_BINARY = /^(?:pwsh|powershell|bash|zsh|sh|cmd|fish|nu)(?:\.exe)?$/i;

function isShellBinary(value: string): boolean {
  const executable = value
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/\\/g, '/')
    .split('/')
    .pop();
  return SHELL_BINARY.test(executable ?? '');
}

function fullCommand(item: Item, raw: Record<string, unknown> | null): string {
  const command = raw?.command ?? raw?.cmd;
  if (Array.isArray(command)) return command.map(String).join(' ');
  if (typeof command === 'string' && command.trim()) return command;
  return item.text || readString(raw, 'command') || readString(raw, 'cmd') || 'Command';
}

function commandFromActions(raw: Record<string, unknown> | null): string | null {
  if (!Array.isArray(raw?.commandActions)) return null;
  for (const action of raw.commandActions) {
    const record = asRecord(action);
    const command = readString(record, 'command');
    if (command?.trim()) return command.trim();
  }
  return null;
}

function commandPayload(command: string): string | null {
  const firstToken = /^\s*("([^"]+)"|'([^']+)'|[^\s]+)/.exec(command);
  if (!firstToken) return null;
  const executable = firstToken[2] ?? firstToken[3] ?? firstToken[1];
  if (!executable || !isShellBinary(executable)) return null;

  const flag = /\s-(?:command|lc|c)\s+/i.exec(command.slice(firstToken[0].length));
  if (!flag) return null;
  const start = firstToken[0].length + flag.index + flag[0].length;
  const payload = command.slice(start).trim();
  const quoted = /^(['"])([\s\S]*)\1$/.exec(payload);
  return (quoted?.[2] ?? payload).trim();
}

function displayCommand(item: Item, raw: Record<string, unknown> | null): string {
  const command = raw?.command ?? raw?.cmd;
  if (Array.isArray(command)) {
    const parts = command.map(String);
    if (parts.length > 2 && isShellBinary(parts[0] ?? '')) {
      return parts[parts.length - 1] ?? '';
    }
    return parts.join(' ');
  }
  if (typeof command === 'string' && command.trim()) {
    return commandPayload(command) ?? commandFromActions(raw) ?? command;
  }
  return item.text || readString(raw, 'command') || readString(raw, 'cmd') || 'Command';
}

function CommandItem({ item }: { item: Item }) {
  const raw = asRecord(item.raw);
  const command = fullCommand(item, raw);
  const commandPreview = displayCommand(item, raw);
  const output =
    readString(raw, 'aggregatedOutput') ??
    readString(raw, 'output') ??
    readString(raw, 'stdout') ??
    readString(raw, 'stderr') ??
    '';
  const exitCode = readNumber(raw, 'exitCode') ?? readNumber(raw, 'exit_code');
  const cwd = readString(raw, 'cwd');
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await desktopBridge.copyText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  };

  return (
    <details className="item-row item-row--detail command">
      <summary>
        <Terminal size={14} aria-hidden="true" className="summary-icon" />
        <code className="command-line">{clampText(commandPreview, 96)}</code>
        {exitCode !== null ? (
          <span className={`chip chip--${exitCode === 0 ? 'ok' : 'bad'}`}>
            exit {exitCode}
          </span>
        ) : null}
      </summary>
      <div className="detail-body">
        <div className="detail-toolbar">
          <code className="command-full">{command}</code>
          <IconButton
            icon={Copy}
            label={copied ? 'Copied command' : 'Copy command'}
            onClick={() => void copy()}
          />
        </div>
        {cwd ? <div className="detail-meta">{cwd}</div> : null}
        {output ? (
          <pre className="command-output">{output}</pre>
        ) : (
          <div className="detail-empty">No output</div>
        )}
      </div>
    </details>
  );
}

export interface FileChange {
  path: string;
  diff: string;
}

export function readFileChanges(item: Item): FileChange[] {
  const raw = asRecord(item.raw);
  const changesRaw = raw?.changes ?? raw?.files;
  const output: FileChange[] = [];

  if (Array.isArray(changesRaw)) {
    for (const change of changesRaw) {
      const record = asRecord(change);
      if (!record) continue;
      const path =
        readString(record, 'path') ??
        readString(record, 'file') ??
        readString(record, 'name') ??
        basename(readString(record, 'path') ?? 'file');
      const diff =
        readString(record, 'diff') ??
        readString(record, 'patch') ??
        readString(record, 'content') ??
        '';
      output.push({ path: path || 'File', diff });
    }
  }

  if (output.length === 0) {
    const patch = item.text ?? readString(raw, 'diff') ?? readString(raw, 'patch') ?? '';
    const path =
      readString(raw, 'path') ?? patch.match(/^\+\+\+ b\/(.+)$/m)?.[1] ?? 'Changes';
    output.push({ path: path, diff: patch });
  }
  return output;
}

function diffCounts(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) removed += 1;
  }
  return { added, removed };
}

function FileChangeItem({ item }: { item: Item }) {
  const files = readFileChanges(item);
  return (
    <div className="item-row item-row--detail file-change">
      <div className="detail-heading">
        <FileDiff size={14} aria-hidden="true" />
        <span className="detail-label">File changes</span>
        <span className="detail-count">{files.length} files</span>
      </div>
      <div className="file-list">
        {files.map((file, index) => {
          const counts = diffCounts(file.diff);
          return (
            <details className="file-entry" key={`${file.path}-${index}`}>
              <summary>
                <ChevronRight size={12} aria-hidden="true" className="summary-chevron" />
                <span className="file-path">{file.path}</span>
                <span className="diff-stat">
                  {counts.added > 0 ? <span className="diff-plus">+{counts.added}</span> : null}
                  {counts.removed > 0 ? (
                    <span className="diff-minus">-{counts.removed}</span>
                  ) : null}
                </span>
              </summary>
              <pre className="diff-block">
                {file.diff.split('\n').map((line, lineIndex) => (
                  <span
                    className={
                      line.startsWith('+') && !line.startsWith('+++')
                        ? 'diff-line diff-line--add'
                        : line.startsWith('-') && !line.startsWith('---')
                          ? 'diff-line diff-line--del'
                          : line.startsWith('@@')
                            ? 'diff-line diff-line--hunk'
                            : 'diff-line'
                    }
                    key={lineIndex}
                  >
                    {line || ' '}
                    {'\n'}
                  </span>
                ))}
              </pre>
            </details>
          );
        })}
      </div>
    </div>
  );
}

function McpItem({ item }: { item: Item }) {
  const raw = asRecord(item.raw);
  const name =
    readString(raw, 'tool') ??
    readString(raw, 'name') ??
    readString(raw, 'server') ??
    item.text ??
    'MCP tool';
  const args = raw?.arguments ?? raw?.args ?? raw?.params;
  const result = raw?.result ?? raw?.output ?? raw?.error;

  return (
    <details className="item-row item-row--detail mcp">
      <summary>
        <Wrench size={14} aria-hidden="true" className="summary-icon" />
        <span className="detail-label">{name}</span>
        <span className="detail-meta">
          {args !== undefined ? 'arguments' : ''}
          {result !== undefined ? ' result' : ''}
        </span>
      </summary>
      <div className="detail-body">
        {args !== undefined ? (
          <div className="detail-section">
            <div className="detail-section-label">Arguments</div>
            <pre className="detail-pre">{serializeUnknown(args)}</pre>
          </div>
        ) : null}
        {result !== undefined ? (
          <div className="detail-section">
            <div className="detail-section-label">Result</div>
            <pre className="detail-pre">{serializeUnknown(result)}</pre>
          </div>
        ) : null}
        {args === undefined && result === undefined ? (
          <div className="detail-empty">No arguments or result</div>
        ) : null}
      </div>
    </details>
  );
}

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
}: {
  media: MediaRef[];
  onOpen?: (media: MediaRef) => void;
}) {
  if (media.length === 0) return null;
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  return (
    <div className="media-gallery">
      {media.map((entry, index) => {
        const label = entry.name ?? entry.path ? basename(entry.name ?? entry.path ?? '') : '';
        const size = formatBytes(entry.bytes);
        if (entry.kind === 'image') {
          const unavailable = failed.has(entry.url);
          return (
            <figure className="media-card" key={`${entry.url}-${index}`}>
              {unavailable ? (
                <div className="media-missing">Image unavailable</div>
              ) : onOpen ? (
                <button
                  type="button"
                  className="media-image-link"
                  title={label || 'Preview image'}
                  onClick={() => onOpen(entry)}
                >
                  <img
                    className="media-image"
                    src={entry.url}
                    alt={label || 'Attached image'}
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
                  title={label || 'Open image'}
                >
                  <img
                    className="media-image"
                    src={entry.url}
                    alt={label || 'Attached image'}
                    onError={() =>
                      setFailed((current) => new Set(current).add(entry.url))
                    }
                  />
                </a>
              )}
              <figcaption>
                <ImageIcon size={12} aria-hidden="true" />
                <span className="media-name">{label || 'Image'}</span>
                {size ? <span className="media-size">{size}</span> : null}
              {onOpen ? (
                <button
                  type="button"
                  className="media-open"
                  aria-label="Preview image in panel"
                  title="Preview in panel"
                  onClick={() => onOpen(entry)}
                >
                  <Maximize2 size={12} aria-hidden="true" />
                  <span>Preview</span>
                </button>
              ) : (
                <a
                  className="media-open"
                  href={entry.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  aria-label="Open image full view"
                  title="Open image full view"
                >
                  <Maximize2 size={12} aria-hidden="true" />
                  <span>Full view</span>
                </a>
              )}
              </figcaption>
            </figure>
          );
        }
        if (entry.kind === 'video') {
          return (
            <figure className="media-card" key={`${entry.url}-${index}`}>
              <div className="media-frame media-frame--video">
                <video controls preload="metadata" src={entry.url} />
              </div>
              <figcaption>
                <Video size={12} aria-hidden="true" />
                <span className="media-name">{label || 'Video'}</span>
                {size ? <span className="media-size">{size}</span> : null}
                {onOpen ? (
                  <button
                    type="button"
                    className="media-open"
                    aria-label="Preview video in panel"
                    title="Preview in panel"
                    onClick={() => onOpen(entry)}
                  >
                    <Maximize2 size={12} aria-hidden="true" />
                    <span>Preview</span>
                  </button>
                ) : (
                  <a
                    className="media-open"
                    href={entry.url}
                    target="_blank"
                    rel="noreferrer noopener"
                    aria-label="Open video full view"
                    title="Open video full view"
                  >
                    <Maximize2 size={12} aria-hidden="true" />
                    <span>Full view</span>
                  </a>
                )}
                <a
                  className="icon-button icon-button--ghost media-download"
                  href={entry.url}
                  download
                  aria-label="Download video"
                  title="Download video"
                >
                  <Download size={13} aria-hidden="true" />
                </a>
              </figcaption>
            </figure>
          );
        }
        if (entry.kind === 'audio') {
          return (
            <figure className="media-card" key={`${entry.url}-${index}`}>
              <div className="media-frame media-frame--audio">
                <audio controls preload="metadata" src={entry.url} />
              </div>
              <figcaption>
                <Music size={12} aria-hidden="true" />
                <span className="media-name">{label || 'Audio'}</span>
                {size ? <span className="media-size">{size}</span> : null}
                {onOpen ? (
                  <button
                    type="button"
                    className="media-open"
                    aria-label="Preview audio in panel"
                    title="Preview in panel"
                    onClick={() => onOpen(entry)}
                  >
                    <Maximize2 size={12} aria-hidden="true" />
                    <span>Preview</span>
                  </button>
                ) : (
                  <a
                    className="media-open"
                    href={entry.url}
                    target="_blank"
                    rel="noreferrer noopener"
                    aria-label="Open audio full view"
                    title="Open audio full view"
                  >
                    <Maximize2 size={12} aria-hidden="true" />
                    <span>Full view</span>
                  </a>
                )}
              </figcaption>
            </figure>
          );
        }
        return (
          <figure className="media-card media-card--file" key={`${entry.url}-${index}`}>
            <figcaption>
              {onOpen ? (
                <button
                  type="button"
                  className="media-file-link"
                  onClick={() => onOpen(entry)}
                >
                  {label || 'File'}
                </button>
              ) : (
                <a href={entry.url} download={label || undefined}>
                  {label || 'File'}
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

function MediaItem({
  item,
  onOpenMedia,
}: {
  item: Item;
  onOpenMedia?: (media: MediaRef) => void;
}) {
  const media = collectMedia(item);
  return (
    <div className="item-row item-row--media">
      {item.text ? <div className="detail-meta">{item.text}</div> : null}
      {media.length > 0 ? (
        <MediaGallery media={media} onOpen={onOpenMedia} />
      ) : (
        <div className="detail-empty">Media unavailable</div>
      )}
    </div>
  );
}

function ErrorItem({ item }: { item: Item }) {
  return (
    <div className="item-row item-row--error">
      <div className="error-banner">
        <AlertTriangle size={14} aria-hidden="true" />
        <span>{item.text ?? 'The session reported an error'}</span>
      </div>
    </div>
  );
}

function GenericItem({ item }: { item: Item }) {
  const raw = item.raw;
  const body = item.text ?? serializeUnknown(raw);
  return (
    <details className="item-row item-row--detail generic">
      <summary>
        <ChevronRight size={13} aria-hidden="true" className="summary-chevron" />
        <span className="detail-label">{item.type}</span>
        <span className="detail-meta">{clampText(body, 80)}</span>
      </summary>
      <div className="detail-body">
        {body ? <pre className="detail-pre">{body}</pre> : <div className="detail-empty">No detail</div>}
      </div>
    </details>
  );
}

const APPROVAL_ACTIONS: { decision: ApprovalDecision; label: string }[] = [
  { decision: 'approved', label: 'Allow' },
  { decision: 'approved_for_session', label: 'Allow for session' },
  { decision: 'denied', label: 'Deny' },
  { decision: 'abort', label: 'Deny + stop' },
];

export function ApprovalRow({
  approval,
  busy,
  onDecision,
}: {
  approval: ApprovalEvent;
  busy: boolean;
  onDecision: (decision: ApprovalDecision) => void;
}) {
  const details = useMemo(() => serializeUnknown(approval.params), [approval.params]);
  return (
    <div className="approval-row">
      <div className="approval-head">
        <AlertTriangle size={14} aria-hidden="true" />
        <span className="approval-kind">{approval.kind || 'Approval required'}</span>
        {busy ? <Spinner /> : null}
      </div>
      {details ? <pre className="approval-detail">{details}</pre> : null}
      <div className="approval-actions">
        {APPROVAL_ACTIONS.map((action) => (
          <button
            type="button"
            className={`button button--small${action.decision === 'approved' ? ' button--accent' : ''}`}
            key={action.decision}
            disabled={busy}
            onClick={() => onDecision(action.decision)}
          >
            {action.label}
          </button>
        ))}
      </div>
    </div>
  );
}
