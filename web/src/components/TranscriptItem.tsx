import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronRight, Copy, Inbox, Pencil, Terminal } from 'lucide-react';
import { collectChatMessage } from '../views/plan/chatIntake';
import '../i18n/pmCatalogs';
import type { ApprovalDecision, ApprovalEvent, Item, MediaRef } from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { dispatchEditUserMessage } from './composer/ComposerMarkdownTools';
import { parseHandoffUserMessage } from '../lib/handoffPromptParse';
import { AiErrorAnalyzeButton } from './AiErrorAnalyzeButton';
import { formatTurnTimestamp } from '../lib/sessionUsage';
import {
  asRecord,
  clampText,
  readNumber,
  readString,
  serializeUnknown,
} from '../lib/format';
import { Markdown } from '../lib/markdown';
import type { TranscriptStore } from '../lib/transcriptStore';
import { IconButton, Spinner } from './ui';
import { useT } from '../i18n/store';
import type { MessageKey } from '../i18n/types';
import {
  FileChangeItem,
  readFileChanges,
  type FileChange,
} from './transcript/FileChangeItem';
import {
  MediaGallery,
  MediaItem,
  collectMedia,
} from './transcript/MediaGallery';
import { GenericFallbackItem, ToolUsageItem } from './transcript/ToolUsageItem';

export { ToolUsageItem, readFileChanges, collectMedia, MediaGallery };
export type { FileChange };

function normalizeType(type: string): string {
  return type.toLowerCase().replace(/[_\s-]/g, '');
}

export const TranscriptItem = memo(function TranscriptItem({
  id,
  store,
  sessionId = null,
  timestampMs = null,
  showAgentHeader = false,
  onOpenFile,
  onOpenMedia,
  onOpenSwarm,
  eagerMedia = false,
}: {
  id: string;
  store: TranscriptStore;
  sessionId?: string | null;
  timestampMs?: number | null;
  showAgentHeader?: boolean;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
  onOpenSwarm?: () => void;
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
        sessionId={sessionId}
        timestampMs={timestampMs}
        showAgentHeader={showAgentHeader}
        onOpenFile={onOpenFile}
        onOpenMedia={onOpenMedia}
        onOpenSwarm={onOpenSwarm}
        eagerMedia={eagerMedia}
      />
    </div>
  );
});

function ItemBody({
  item,
  sessionId,
  timestampMs,
  showAgentHeader,
  onOpenFile,
  onOpenMedia,
  onOpenSwarm,
  eagerMedia,
}: {
  item: Item;
  sessionId?: string | null;
  timestampMs?: number | null;
  showAgentHeader?: boolean;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
  onOpenSwarm?: () => void;
  eagerMedia?: boolean;
}) {
  const type = normalizeType(item.type);
  switch (type) {
    case 'usermessage':
      return (
        <UserMessage
          item={item}
          timestampMs={timestampMs}
          onOpenFile={onOpenFile}
          onOpenMedia={onOpenMedia}
          eagerMedia={eagerMedia}
        />
      );
    case 'agentmessage':
      return (
        <AgentMessage
          item={item}
          showHeader={showAgentHeader}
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
    case 'customtoolcall':
    case 'websearchcall':
    case 'websearch':
    case 'toolsearchcall':
    case 'functioncalloutput':
    case 'customtoolcalloutput':
    case 'toolsearchoutput':
    case 'mcptoolcall':
      return <ToolUsageItem item={item} onOpenSwarm={onOpenSwarm} />;
    case 'filechange':
      return <FileChangeItem item={item} />;
    case 'image':
    case 'video':
    case 'audio':
    case 'media':
      return <MediaItem item={item} onOpenMedia={onOpenMedia} eagerMedia={eagerMedia} />;
    case 'error':
      return <ErrorItem item={item} sessionId={sessionId} />;
    default:
      return <GenericFallbackItem item={item} />;
  }
}

function UserMessage({
  item,
  timestampMs = null,
  onOpenFile,
  onOpenMedia,
  eagerMedia,
}: {
  item: Item;
  timestampMs?: number | null;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
  eagerMedia?: boolean;
}) {
  const { t, locale } = useT();
  const [copied, setCopied] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const parsedHandoff = useMemo(() => parseHandoffUserMessage(item.text), [item.text]);
  const messageText = parsedHandoff.isHandoff ? parsedHandoff.userText : (item.text ?? '');
  const media = useMemo(() => collectMedia(item), [item]);
  const formattedTime = useMemo(() => {
    const rawTs = timestampMs ?? readNumber(asRecord(item.raw), 'timestamp') ?? null;
    return rawTs ? formatTurnTimestamp(rawTs, locale) : null;
  }, [item.raw, locale, timestampMs]);
  useEffect(() => {
    setLightboxIndex(null);
  }, [item.id]);

  const copyMessage = async () => {
    if (!messageText) return;
    try {
      await desktopBridge.copyText(messageText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  const editMessage = () => {
    if (!messageText) return;
    dispatchEditUserMessage({ text: messageText, itemId: item.id });
  };

  return (
    <div className="item-row item-row--user" data-message-role="user">
      <div className="user-message" data-handoff-stripped={parsedHandoff.isHandoff ? 'true' : undefined}>
        <div className="user-content">
          {messageText ? (
            <Markdown
              source={messageText}
              onOpenFile={onOpenFile}
              media={media}
              onOpenMediaIndex={setLightboxIndex}
            />
          ) : (
            <span className="muted">{t('console.item.emptyMessage')}</span>
          )}
          <MediaGallery
            media={media}
            onOpen={onOpenMedia}
            eager={eagerMedia}
            viewerIndex={lightboxIndex}
            onViewerIndexChange={setLightboxIndex}
          />
        </div>
        {messageText || formattedTime ? (
          <div className="user-message__footer">
            {formattedTime ? (
              <time
                className="user-message__time"
                dateTime={formattedTime.iso}
                title={formattedTime.title}
                data-testid="user-msg-time"
              >
                {formattedTime.clock}
              </time>
            ) : null}
            {messageText ? (
              <div className="user-message__actions">
                <button type="button" className="user-message__action-btn" data-testid="user-msg-collect"
                  title={t('pm.collect.title')} aria-label={t('pm.collect.title')}
                  onClick={event => collectChatMessage(event.currentTarget, messageText, item.id)}>
                  <Inbox size={12} aria-hidden="true" /><span>{t('pm.collect.title')}</span>
                </button>
                <button
                  type="button"
                  className={`user-message__action-btn${copied ? ' is-copied' : ''}`}
                  aria-label={copied ? t('console.item.copiedMessage') : t('console.item.copyMessage')}
                  title={copied ? t('console.item.copiedMessage') : t('console.item.copyMessage')}
                  data-testid="user-msg-copy"
                  onClick={() => void copyMessage()}
                >
                  {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  <span>{copied ? t('console.item.copiedMessage') : t('console.item.copyMessage')}</span>
                </button>
                <button
                  type="button"
                  className="user-message__action-btn"
                  aria-label={t('console.item.editMessage')}
                  title={t('console.item.editMessage')}
                  data-testid="user-msg-edit"
                  onClick={editMessage}
                >
                  <Pencil size={12} aria-hidden="true" />
                  <span>{t('console.item.editMessage')}</span>
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function AgentMessage({
  item,
  showHeader = false,
  onOpenFile,
  onOpenMedia,
  eagerMedia,
}: {
  item: Item;
  showHeader?: boolean;
  onOpenFile?: (path: string) => void;
  onOpenMedia?: (media: MediaRef) => void;
  eagerMedia?: boolean;
}) {
  const { t } = useT();
  const text = item.text ?? '';
  const trimmedText = text.trim();
  const media = useMemo(() => collectMedia(item), [item]);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  useEffect(() => {
    setLightboxIndex(null);
  }, [item.id]);
  const rawStatus = String(asRecord(item.raw)?.status ?? '').toLowerCase();
  if (!trimmedText && media.length === 0 && (rawStatus === 'completed' || text.length > 0)) {
    return null;
  }
  return (
    <div
      className="item-row item-row--agent"
      data-item-id={item.id}
      data-message-role="agent"
    >
      <div className="agent-message">
        {showHeader ? (
          <div className="item-author item-author--agent">
            <span className="agent-message__mark" aria-hidden="true" />
            <span>{t('console.item.agentReply')}</span>
          </div>
        ) : null}
        <div className="agent-message__content">
          {trimmedText ? (
            <Markdown
              source={text}
              onOpenFile={onOpenFile}
              media={media}
              onOpenMediaIndex={setLightboxIndex}
            />
          ) : media.length === 0 ? (
            <span className="muted">{t('console.item.working')}</span>
          ) : null}
          <MediaGallery
            media={media}
            onOpen={onOpenMedia}
            eager={eagerMedia}
            viewerIndex={lightboxIndex}
            onViewerIndexChange={setLightboxIndex}
          />
        </div>
      </div>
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
        <ChevronRight size={13} aria-hidden="true" className="summary-chevron" />
        <Terminal size={14} aria-hidden="true" className="summary-icon" />
        <span className="detail-label">{t('console.item.ranCommand')}</span>
        <code className="command-line" title={command}>{clampText(commandPreview, 96)}</code>
        {exitCode !== null ? (
          <span className={`chip chip--${exitCode === 0 ? 'ok' : 'bad'}`}>
            {t('console.terminal.exit', { code: exitCode })}
          </span>
        ) : null}
      </summary>
      <div className="detail-body">
        <div className="detail-toolbar">
          <code className="command-full">{command}</code>
          <IconButton
            icon={copied ? Check : Copy}
            label={copied ? t('console.item.copiedCommand') : t('console.item.copyCommand')}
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

function ErrorItem({ item, sessionId = null }: { item: Item; sessionId?: string | null }) {
  const { t } = useT();
  const errorMessage = item.text ?? t('console.item.sessionError');
  return (
    <div className="item-row item-row--error">
      <div className="error-banner">
        <AlertTriangle size={14} aria-hidden="true" />
        <span>{errorMessage}</span>
        <AiErrorAnalyzeButton errorMessage={errorMessage} source="transcript-error" sessionId={sessionId} />
      </div>
    </div>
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
  focused = false,
  onDecision,
}: {
  approval: ApprovalEvent;
  busy: boolean;
  focused?: boolean;
  onDecision: (decision: ApprovalDecision) => void;
}) {
  const { t } = useT();
  const details = useMemo(() => serializeUnknown(approval.params), [approval.params]);
  const offeredOptions = useMemo(() => {
    const params = asRecord(approval.params);
    if (!params || !Array.isArray(params.options)) return [];
    return params.options.flatMap((entry) => {
      const option = asRecord(entry);
      const label = option ? readString(option, 'name') ?? readString(option, 'label') : null;
      const detail = option ? readString(option, 'description') : null;
      return label ? [{ label, detail }] : [];
    });
  }, [approval.params]);
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focused) return;
    rowRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [focused]);
  return (
    <div
      ref={rowRef}
      className={`approval-row${focused ? ' approval-row--targeted' : ''}`}
      data-approval-id={approval.approvalId}
      data-notification-target={focused ? 'true' : undefined}
    >
      <div className="approval-head">
        <AlertTriangle size={14} aria-hidden="true" />
        <span className="approval-kind">
          {approval.kind || t('console.approval.required')}
        </span>
        {busy ? <Spinner /> : null}
      </div>
      {details ? <pre className="approval-detail">{details}</pre> : null}
      {offeredOptions.length > 0 ? (
        <div className="approval-options" aria-label={t('console.approval.options')}>
          {offeredOptions.map((option) => (
            <span className="approval-option" key={option.label}>
              {option.label}
              {option.detail ? <span className="approval-option__detail">{option.detail}</span> : null}
            </span>
          ))}
        </div>
      ) : null}
      <div className="approval-actions">
        {APPROVAL_ACTIONS.map((action) => (
          <button
            type="button"
            className={`button button--small${
              action.decision === 'approved' ? ' button--accent' : ''
            }`}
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
