import { useState } from 'react';
import { Check, ChevronRight, CircleAlert, Clock, Copy, Globe, Minus, Search, Terminal, Wrench } from 'lucide-react';
import type { Item, ToolCallInfo } from '../../lib/api';
import { extractSwarmToolSummary } from '../../lib/agySwarmModel';
import { desktopBridge } from '../../lib/desktop';
import {
  asRecord,
  clampText,
  readNumber,
  readString,
  serializeUnknown,
} from '../../lib/format';
import { IconButton } from '../ui';
import { SwarmToolSummary } from '../swarm/SwarmToolSummary';
import { AiErrorAnalyzeButton } from '../AiErrorAnalyzeButton';
import { useT } from '../../i18n/store';

const SHELL_TOOL_NAME = /^(?:exec_command|shell|command|exec|bash|pwsh|powershell)$/i;

function normalizeType(type: string): string {
  return type.toLowerCase().replace(/[_\s-]/g, '');
}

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
  if (tool.exitCode === 0 || /^(success|succeeded|completed|done|ok)$/i.test(tool.status ?? '')) return 'ok';
  return 'idle';
}

export function GenericFallbackItem({ item }: { item: Item }) {
  const { t } = useT();
  const body = item.text ?? serializeUnknown(item.raw);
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

export function ToolUsageItem({
  item,
  onOpenSwarm,
}: {
  item: Item;
  onOpenSwarm?: () => void;
}) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);
  const swarmSummary = extractSwarmToolSummary(item);
  if (swarmSummary) {
    return (
      <SwarmToolSummary
        info={swarmSummary}
        itemId={item.id}
        onOpenSwarm={onOpenSwarm}
      />
    );
  }

  const tool = toolOfItem(item);
  if (!tool) return <GenericFallbackItem item={item} />;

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
        [tool.namespace, tool.name].filter(Boolean).join(' · ') ||
          toolSearchQuery(tool) ||
          item.type,
        110,
      );
  const output = tool.stdout ?? tool.output ?? '';
  const statusTone = toolTone(tool);
  const statusLabel =
    tool.exitCode !== null
      ? t('console.terminal.exit', { code: tool.exitCode })
      : tool.status ?? t('console.item.toolUnknown');
  const StatusIcon = { ok: Check, bad: CircleAlert, warn: Clock, idle: Minus }[statusTone];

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
        <ChevronRight size={13} aria-hidden="true" className="summary-chevron" />
        <Glyph size={14} aria-hidden="true" className="summary-icon" />
        <span className="detail-label">{label}</span>
        <code className="tool-command" title={tool.command ?? detailLine}>{detailLine}</code>
        <span
          className={`tool-status-dot tool-status-dot--${statusTone}`}
          title={statusLabel}
          role="img"
          aria-label={statusLabel}
        >
          <StatusIcon size={14} aria-hidden="true" />
        </span>
      </summary>
      <div className="detail-body tool-usage-body">
        {isCommand ? (
          <>
            <div className="detail-toolbar">
              <code className="command-full">{tool.command ?? t('console.item.toolCall')}</code>
              {tool.command ? (
                <IconButton
                  icon={copied ? Check : Copy}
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
                {statusTone === 'bad' ? (
                  <AiErrorAnalyzeButton
                    errorMessage={tool.stderr}
                    source={`command:${tool.command ?? label}`}
                    cwd={tool.cwd ?? undefined}
                  />
                ) : null}
              </div>
            ) : null}
            {tool.truncated ? (
              <div className="detail-empty">{t('console.item.outputTruncated')}</div>
            ) : null}
          </>
        ) : (
          <>
            {name || tool.namespace ? (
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
                    <code className="tool-list__item" key={entry}>
                      {entry}
                    </code>
                  ))}
                </div>
              </div>
            ) : null}
            {tool.error ? (
              <div className="detail-section">
                <div className="detail-section-label">{t('console.item.error')}</div>
                <pre className="detail-pre">{tool.error}</pre>
                <AiErrorAnalyzeButton
                  errorMessage={tool.error}
                  source={`tool:${name || label}`}
                  details={tool.command ?? argumentsBody}
                />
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
