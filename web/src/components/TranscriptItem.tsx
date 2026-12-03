import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ChevronRight,
  Copy,
  Download,
  FileDiff,
  Globe,
  Image as ImageIcon,
  Maximize2,
  Music,
  Search,
  Terminal,
  Video,
  Wrench,
} from 'lucide-react';
import type { ApprovalDecision, ApprovalEvent, Item, MediaRef, ToolCallInfo } from '../lib/api';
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
import { useT } from '../i18n/store';
import type { MessageKey } from '../i18n/types';

function normalizeType(type: string): string {
  return type.toLowerCase().replace(/[_\s-]/g, '');
}

export function TranscriptItem({
  id,
  store,
  onOpenFile,
  onOpenMedia,
  eagerMedia = false,
}: {
  id: string;
  store: TranscriptStore;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
  eagerMedia?: boolean;
}) {
  const [item, setItem] = useState<Item | null>(store.getItem(id) ?? null);

  useEffect(() => {
    const unsubscribe = store.subscribeItem(id, (next) => setItem(next));
    setItem(store.getItem(id) ?? null);
    return unsubscribe;
  }, [id, store]);

  if (!item) return null;
  return (
    <div className="transcript-item" data-transcript-item={id}>
      <ItemBody
        item={item}
        onOpenFile={onOpenFile}
        onOpenMedia={onOpenMedia}
        eagerMedia={eagerMedia}
      />
    </div>
  );
}

function ItemBody({
  item,
  onOpenFile,
  onOpenMedia,
  eagerMedia,
}: {
  item: Item;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
  eagerMedia?: boolean;
}) {
  const type = normalizeType(item.type);
  switch (type) {
    case 'usermessage':
      return (
        <UserMessage
          item={item}
          onOpenFile={onOpenFile}
          onOpenMedia={onOpenMedia}
          eagerMedia={eagerMedia}
        />
      );
    case 'agentmessage':
      return (
        <AgentMessage
          item={item}
          onOpenFile={onOpenFile}
          onOpenMedia={onOpenMedia}
          eagerMedia={eagerMedia}
        />
      );
    case 'reasoning':
      return <ReasoningItem item={item} />;
    case 'commandexecution':
      return <CommandItem item={item} />;
    case 'functioncall':
      return <ToolUsageItem item={item} />;
    case 'customtoolcall':
      return <ToolUsageItem item={item} />;
    case 'websearchcall':
    case 'websearch':
      return <ToolUsageItem item={item} />;
    case 'toolsearchcall':
      return <ToolUsageItem item={item} />;
    case 'functioncalloutput':
    case 'customtoolcalloutput':
    case 'toolsearchoutput':
      return <ToolUsageItem item={item} />;
    case 'filechange':
      return <FileChangeItem item={item} />;
    case 'mcptoolcall':
      return <ToolUsageItem item={item} />;
    case 'image':
    case 'video':
    case 'audio':
    case 'media':
      return <MediaItem item={item} onOpenMedia={onOpenMedia} eagerMedia={eagerMedia} />;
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
  eagerMedia,
}: {
  item: Item;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
  eagerMedia?: boolean;
}) {
  const { t } = useT();
  return (
    <div className="item-row item-row--user">
      <div className="user-message">
        <div className="item-author">{t('console.item.you')}</div>
        <div className="user-content">
          {item.text ? (
            <Markdown source={item.text} onOpenFile={onOpenFile} />
          ) : (
            <span className="muted">{t('console.item.emptyMessage')}</span>
          )}
          <MediaGallery
            media={collectMedia(item)}
            onOpen={onOpenMedia}
            eager={eagerMedia}
          />
        </div>
      </div>
    </div>
  );
}

function AgentMessage({
  item,
  onOpenFile,
  onOpenMedia,
  eagerMedia,
}: {
  item: Item;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
  eagerMedia?: boolean;
}) {
  const { t } = useT();
  const text = item.text ?? '';
  const media = collectMedia(item);
  return (
    <div className="item-row item-row--agent" data-item-id={item.id}>
      {text ? (
        <Markdown source={text} onOpenFile={onOpenFile} />
      ) : (
        <span className="muted">{t('console.item.working')}</span>
      )}
      <MediaGallery media={media} onOpen={onOpenMedia} eager={eagerMedia} />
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
  const { t } = useT();
  const text = reasoningText(item);
  const summary = firstLine(text);
  const hasSummary = summary !== '' && summary.toLowerCase() !== 'reasoning';
  return (
    <details className="item-row item-row--detail reasoning">
      <summary>
        <ChevronRight size={13} aria-hidden="true" className="summary-chevron" />
        <span className="detail-label">{t('console.item.reasoning')}</span>
        {hasSummary ? <span className="detail-summary">{clampText(summary, 140)}</span> : null}
      </summary>
      <div className="detail-body">
        {text ? (
          <pre className="reasoning-text">{text}</pre>
        ) : (
          <div className="detail-empty">{t('console.item.noReasoning')}</div>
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
  const { t } = useT();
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
        <span className="detail-label">{t('console.item.ranCommand')}</span>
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
          <div className="detail-empty">{t('console.item.noOutput')}</div>
        )}
      </div>
    </details>
  );
}

const SHELL_TOOL_NAME = /^(?:exec_command|shell|command|exec|bash|pwsh|powershell)$/i;

function toolOfItem(item: Item): ToolCallInfo | null {
  if (item.tool) return item.tool;
  const raw = asRecord(item.raw);
  if (!raw) return null;
  const type = normalizeType(item.type);
  const rawArguments = raw.arguments ?? raw.input ?? raw.action;
  const argumentRecord = asRecord(rawArguments);
  const command =
    readString(raw, 'command') ??
    readString(argumentRecord, 'cmd') ??
    readString(argumentRecord, 'command');
  const output = raw.output ?? raw.result ?? raw.aggregated_output;
  return {
    type,
    name: readString(raw, 'name') ?? readString(raw, 'tool'),
    namespace: readString(raw, 'namespace') ?? readString(raw, 'server'),
    callId: readString(raw, 'call_id') ?? readString(raw, 'id') ?? item.id,
    status: readString(raw, 'status'),
    arguments: rawArguments,
    argumentsText: serializeUnknown(rawArguments),
    command,
    cwd: readString(raw, 'cwd'),
    exitCode: readNumber(raw, 'exitCode') ?? readNumber(raw, 'exit_code'),
    durationMs: readNumber(raw, 'durationMs'),
    output: output === undefined ? null : serializeUnknown(output),
    stdout: readString(raw, 'stdout'),
    stderr: readString(raw, 'stderr'),
    error: readString(raw, 'error'),
    tools: null,
    truncated: false,
  };
}

function toolSearchQuery(tool: ToolCallInfo): string {
  const args = asRecord(tool.arguments);
  return (
    readString(args, 'query') ??
    readString(args, 'q') ??
    tool.command ??
    tool.name ??
    ''
  );
}

function toolTone(tool: ToolCallInfo): 'ok' | 'bad' | 'warn' | 'idle' {
  if (tool.exitCode !== null && tool.exitCode !== 0) return 'bad';
  if (/error|fail|interrupt|cancel/i.test(tool.status ?? '') || tool.error) return 'bad';
  if (/in[\s_-]?progress|running|pending|wait/i.test(tool.status ?? '')) return 'warn';
  if (tool.status) return 'ok';
  return 'idle';
}

export function ToolUsageItem({ item }: { item: Item }) {
  const { t } = useT();
  const tool = toolOfItem(item);
  if (!tool) return <GenericItem item={item} />;

  const type = normalizeType(item.type);
  const name = tool.name ?? '';
  const isCommand =
    type === 'commandexecution' ||
    (type === 'functioncall' && SHELL_TOOL_NAME.test(name)) ||
    (tool.command !== null && SHELL_TOOL_NAME.test(name));
  const isWebSearch = type === 'websearchcall' || type === 'websearch';
  const isToolSearch = type === 'toolsearchcall' || type === 'toolsearchoutput';
  const isCustom = type === 'customtoolcall' || type === 'customtoolcalloutput';
  const isOutput = type.endsWith('output');
  let label = t('console.item.toolCall');
  if (isOutput) label = t('console.item.toolOutput');
  else if (isCommand) label = t('console.item.ranCommand');
  else if (isWebSearch) label = t('console.item.webSearch');
  else if (isToolSearch) label = t('console.item.toolSearch');
  else if (isCustom) label = t('console.item.customTool');
  const detailLine = isCommand
    ? clampText(tool.command ?? tool.name ?? '', 110)
    : clampText(
        [tool.namespace, tool.name].filter(Boolean).join(' · ') || toolSearchQuery(tool) || item.type,
        110,
      );
  const output = tool.stdout ?? tool.output ?? '';
  const statusTone = toolTone(tool);
  const statusLabel =
    tool.exitCode !== null ? `exit ${tool.exitCode}` : tool.status ?? t('console.item.toolUnknown');
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    if (!tool.command) return;
    try {
      await desktopBridge.copyText(tool.command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  };

  const Glyph = isCommand ? Terminal : isWebSearch ? Globe : isToolSearch ? Search : Wrench;
  const query = toolSearchQuery(tool);
  const argumentsBody =
    tool.argumentsText ??
    (tool.arguments === undefined ? '' : serializeUnknown(tool.arguments));

  return (
    <details
      className={`item-row item-row--detail tool-usage${isOutput ? ' tool-usage--output' : ''}`}
      data-item-id={item.id}
    >
      <summary>
        <Glyph size={14} aria-hidden="true" className="summary-icon" />
        <span className="detail-label">{label}</span>
        <code className="tool-command">{detailLine}</code>
        <span
          className={`tool-status-dot tool-status-dot--${statusTone}`}
          title={statusLabel}
          aria-label={statusLabel}
        />
      </summary>
      <div className="detail-body tool-usage-body">
        {isCommand ? (
          <>
            <div className="detail-toolbar">
              <code className="command-full">{tool.command ?? t('console.item.toolCall')}</code>
              {tool.command ? (
                <IconButton
                  icon={Copy}
                  label={copied ? t('console.item.copiedCommand') : t('console.item.copyCommand')}
                  onClick={() => void copy()}
                />
              ) : null}
            </div>
            <div className="detail-meta tool-meta">
              {tool.cwd ? <span>{tool.cwd}</span> : null}
              {tool.exitCode !== null ? (
                <span className={`chip chip--${tool.exitCode === 0 ? 'ok' : 'bad'}`}>
                  {t('console.terminal.exit', { code: tool.exitCode })}
                </span>
              ) : null}
              {tool.durationMs !== null ? <span>{tool.durationMs} ms</span> : null}
            </div>
            {output ? (
              <pre className="tool-output">{output}</pre>
            ) : (
              <div className="detail-empty">{t('console.item.noOutput')}</div>
            )}
            {tool.stderr ? (
              <div className="detail-section">
                <div className="detail-section-label">{t('console.item.stderr')}</div>
                <pre className="tool-output">{tool.stderr}</pre>
              </div>
            ) : null}
            {tool.truncated ? (
              <div className="detail-empty">{t('console.item.outputTruncated')}</div>
            ) : null}
          </>
        ) : (
          <>
            {(name || tool.namespace) ? (
              <div className="detail-meta tool-meta">
                {tool.namespace ? <span>{tool.namespace}</span> : null}
                {name ? <span>{name}</span> : null}
                {tool.status ? <span>{tool.status}</span> : null}
              </div>
            ) : null}
            {isWebSearch && query ? (
              <div className="detail-section">
                <div className="detail-section-label">{t('console.item.query')}</div>
                <pre className="detail-pre tool-query">{query}</pre>
              </div>
            ) : null}
            {argumentsBody && !isWebSearch ? (
              <div className="detail-section">
                <div className="detail-section-label">{t('console.item.arguments')}</div>
                <pre className="detail-pre">{argumentsBody}</pre>
              </div>
            ) : null}
            {tool.tools && tool.tools.length > 0 ? (
              <div className="detail-section">
                <div className="detail-section-label">
                  {t('console.item.tools', { count: tool.tools.length })}
                </div>
                <div className="tool-list">
                  {tool.tools.map((entry) => (
                    <code className="tool-list__item" key={entry}>{entry}</code>
                  ))}
                </div>
              </div>
            ) : null}
            {tool.error ? (
              <div className="detail-section">
                <div className="detail-section-label">{t('console.item.error')}</div>
                <pre className="detail-pre">{tool.error}</pre>
              </div>
            ) : null}
            {output ? (
              <div className="detail-section">
                <div className="detail-section-label">{t('console.item.result')}</div>
                <pre className="tool-output">{output}</pre>
              </div>
            ) : argumentsBody || tool.tools ? null : (
              <div className="detail-empty">{t('console.item.noArguments')}</div>
            )}
            {tool.truncated ? (
              <div className="detail-empty">{t('console.item.outputTruncated')}</div>
            ) : null}
          </>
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
  const { t } = useT();
  const files = readFileChanges(item);
  return (
    <div className="item-row item-row--detail file-change">
      <div className="detail-heading">
        <FileDiff size={14} aria-hidden="true" />
        <span className="detail-label">{t('console.item.fileChanges')}</span>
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
            <figure className="media-card" key={`${entry.url}-${index}`}>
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
            <figure className="media-card" key={`${entry.url}-${index}`}>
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

function ErrorItem({ item }: { item: Item }) {
  const { t } = useT();
  return (
    <div className="item-row item-row--error">
      <div className="error-banner">
        <AlertTriangle size={14} aria-hidden="true" />
        <span>{item.text ?? t('console.item.sessionError')}</span>
      </div>
    </div>
  );
}

function GenericItem({ item }: { item: Item }) {
  const { t } = useT();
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
        {body ? (
          <pre className="detail-pre">{body}</pre>
        ) : (
          <div className="detail-empty">{t('console.item.noDetail')}</div>
        )}
      </div>
    </details>
  );
}

const APPROVAL_ACTIONS: { decision: ApprovalDecision; label: MessageKey }[] = [
  { decision: 'approved', label: 'console.approval.allow' },
  { decision: 'approved_for_session', label: 'console.approval.allowSession' },
  { decision: 'denied', label: 'console.approval.denyAction' },
  { decision: 'abort', label: 'console.approval.denyStop' },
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
  const { t } = useT();
  const details = useMemo(() => serializeUnknown(approval.params), [approval.params]);
  return (
    <div className="approval-row">
      <div className="approval-head">
        <AlertTriangle size={14} aria-hidden="true" />
        <span className="approval-kind">
          {approval.kind || t('console.approval.required')}
        </span>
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
            {t(action.label)}
          </button>
        ))}
      </div>
    </div>
  );
}
