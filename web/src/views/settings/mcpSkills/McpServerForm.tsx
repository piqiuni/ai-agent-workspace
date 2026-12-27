import { useState, type FormEvent } from 'react';
import { Lock, Plus, Trash2, X } from 'lucide-react';
import type {
  McpServerView,
  McpSource,
  McpTransport,
  UpsertMcpServerInput,
} from '../../../lib/api';
import { FieldError } from '../../../components/ui';
import { useT } from '../../../i18n/store';
import { formatArgsLines, MCP_NAME_REGEX, parseArgsLines } from './helpers';

interface SecretRow {
  id: string;
  key: string;
  value: string;
}

function emptyRow(index: number): SecretRow {
  return { id: `row-${Date.now()}-${index}`, key: '', value: '' };
}

export function McpServerForm({
  editing,
  busy,
  onSave,
  onCancel,
}: {
  editing: McpServerView | null;
  busy: boolean;
  onSave: (source: McpSource, name: string, input: UpsertMcpServerInput) => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useT();
  const [source, setSource] = useState<McpSource>(editing?.source ?? 'codex');
  const [name, setName] = useState(editing?.name ?? '');
  const [transport, setTransport] = useState<McpTransport>(editing?.transport ?? 'stdio');
  const [command, setCommand] = useState(editing?.command ?? '');
  const [argsText, setArgsText] = useState(editing ? formatArgsLines(editing.args) : '');
  const [url, setUrl] = useState(editing?.url ?? '');
  const [enabled, setEnabled] = useState(editing?.enabled ?? true);
  const [keptEnvKeys, setKeptEnvKeys] = useState<string[]>(
    editing ? editing.envKeys.map((entry) => entry.key) : [],
  );
  const [newEnvRows, setNewEnvRows] = useState<SecretRow[]>([emptyRow(0)]);
  const [keptHeaderKeys, setKeptHeaderKeys] = useState<string[]>(
    editing ? editing.headerKeys.map((entry) => entry.key) : [],
  );
  const [newHeaderRows, setNewHeaderRows] = useState<SecretRow[]>([emptyRow(1)]);
  const [localError, setLocalError] = useState('');

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setLocalError('');
    const trimmedName = name.trim();
    if (!MCP_NAME_REGEX.test(trimmedName)) {
      setLocalError(t('mcpSkills.mcp.error.nameRequired'));
      return;
    }
    if (transport === 'stdio' && !command.trim()) {
      setLocalError(t('mcpSkills.mcp.error.commandRequired'));
      return;
    }
    if (transport !== 'stdio') {
      try {
        const parsed = new URL(url.trim());
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          setLocalError(t('mcpSkills.mcp.error.urlRequired'));
          return;
        }
      } catch {
        setLocalError(t('mcpSkills.mcp.error.urlRequired'));
        return;
      }
    }

    const env: Record<string, string> = {};
    for (const row of newEnvRows) {
      const k = row.key.trim();
      if (k && row.value.length > 0) env[k] = row.value;
    }
    const headers: Record<string, string> = {};
    for (const row of newHeaderRows) {
      const k = row.key.trim();
      if (k && row.value.length > 0) headers[k] = row.value;
    }

    const payload: UpsertMcpServerInput = {
      transport,
      command: transport === 'stdio' ? command.trim() : null,
      args: transport === 'stdio' ? parseArgsLines(argsText) : [],
      url: transport !== 'stdio' ? url.trim() : null,
      enabled,
      keepEnvKeys: keptEnvKeys,
      env: Object.keys(env).length > 0 ? env : undefined,
      keepHeaderKeys: keptHeaderKeys,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
    };

    try {
      await onSave(source, trimmedName, payload);
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : t('mcpSkills.mcp.error.save'));
    }
  };

  return (
    <form className="mcp-form-card" onSubmit={handleSubmit}>
      <div className="mcp-form-head">
        <h4>
          {editing
            ? t('mcpSkills.mcp.formEditTitle', { name: editing.name })
            : t('mcpSkills.mcp.formAddTitle')}
        </h4>
        <button
          type="button"
          className="button button--small button--ghost"
          onClick={onCancel}
          aria-label={t('mcpSkills.action.cancel')}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>

      <div className="mcp-form-grid">
        <label className="field">
          <span className="field-label">{t('mcpSkills.mcp.fieldSource')}</span>
          <select
            value={source}
            disabled={Boolean(editing) || busy}
            onChange={(event) => setSource(event.target.value as McpSource)}
          >
            <option value="codex">{t('mcpSkills.mcp.sourceCodexGlobal')}</option>
            <option value="claude">{t('mcpSkills.mcp.sourceClaudeGlobal')}</option>
            <option value="agy">{t('mcpSkills.mcp.sourceAgyGlobal')}</option>
          </select>
        </label>

        <label className="field">
          <span className="field-label">{t('mcpSkills.mcp.fieldName')}</span>
          <input
            type="text"
            value={name}
            disabled={Boolean(editing) || busy}
            placeholder={t('mcpSkills.mcp.fieldNamePlaceholder')}
            onChange={(event) => setName(event.target.value)}
          />
        </label>

        <label className="field">
          <span className="field-label">{t('mcpSkills.mcp.fieldTransport')}</span>
          <select
            value={transport}
            disabled={busy}
            onChange={(event) => setTransport(event.target.value as McpTransport)}
          >
            <option value="stdio">{t('mcpSkills.mcp.transportStdio')}</option>
            <option value="http">{t('mcpSkills.mcp.transportHttp')}</option>
            <option value="sse">{t('mcpSkills.mcp.transportSse')}</option>
          </select>
        </label>

        <label className="mcp-checkbox-field">
          <input
            type="checkbox"
            checked={enabled}
            disabled={busy}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          <span>{t('mcpSkills.mcp.fieldEnabled')}</span>
        </label>
      </div>

      {transport === 'stdio' ? (
        <>
          <label className="field">
            <span className="field-label">{t('mcpSkills.mcp.fieldCommand')}</span>
            <input
              type="text"
              value={command}
              disabled={busy}
              placeholder={t('mcpSkills.mcp.fieldCommandPlaceholder')}
              onChange={(event) => setCommand(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">{t('mcpSkills.mcp.fieldArgs')}</span>
            <textarea
              className="mcp-textarea"
              rows={3}
              value={argsText}
              disabled={busy}
              placeholder={t('mcpSkills.mcp.fieldArgsPlaceholder')}
              onChange={(event) => setArgsText(event.target.value)}
            />
          </label>
        </>
      ) : (
        <label className="field">
          <span className="field-label">{t('mcpSkills.mcp.fieldUrl')}</span>
          <input
            type="url"
            value={url}
            disabled={busy}
            placeholder={t('mcpSkills.mcp.fieldUrlPlaceholder')}
            onChange={(event) => setUrl(event.target.value)}
          />
        </label>
      )}

      {keptEnvKeys.length > 0 ? (
        <div className="mcp-secret-section">
          <span className="field-label">{t('mcpSkills.mcp.fieldExistingEnv')}</span>
          <div className="mcp-secret-chips">
            {keptEnvKeys.map((key) => (
              <span key={key} className="mcp-secret-chip">
                <Lock size={11} aria-hidden="true" />
                <span>{key}</span>
                <span className="mcp-secret-mask">{'••••'}</span>
                <button
                  type="button"
                  className="mcp-chip-remove"
                  aria-label={t('mcpSkills.mcp.removeExisting', { key })}
                  onClick={() => setKeptEnvKeys((list) => list.filter((item) => item !== key))}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        </div>
      ) : null}

      <div className="mcp-secret-section">
        <div className="mcp-secret-head">
          <span className="field-label">{t('mcpSkills.mcp.fieldNewEnv')}</span>
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={() => setNewEnvRows((rows) => [...rows, emptyRow(rows.length)])}
          >
            <Plus size={12} aria-hidden="true" />
            <span>{t('mcpSkills.mcp.addEntry')}</span>
          </button>
        </div>
        {newEnvRows.map((row) => (
          <div key={row.id} className="mcp-kv-row">
            <input
              type="text"
              value={row.key}
              disabled={busy}
              placeholder={t('mcpSkills.mcp.keyPlaceholder')}
              onChange={(event) =>
                setNewEnvRows((rows) =>
                  rows.map((item) =>
                    item.id === row.id ? { ...item, key: event.target.value } : item,
                  ),
                )
              }
            />
            <input
              type="password"
              autoComplete="off"
              value={row.value}
              disabled={busy}
              placeholder={t('mcpSkills.mcp.secretPlaceholder')}
              onChange={(event) =>
                setNewEnvRows((rows) =>
                  rows.map((item) =>
                    item.id === row.id ? { ...item, value: event.target.value } : item,
                  ),
                )
              }
            />
            <button
              type="button"
              className="button button--small button--ghost"
              aria-label={t('mcpSkills.action.delete')}
              onClick={() =>
                setNewEnvRows((rows) =>
                  rows.length <= 1 ? [emptyRow(0)] : rows.filter((item) => item.id !== row.id),
                )
              }
            >
              <Trash2 size={12} aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>

      {transport !== 'stdio' ? (
        <>
          {keptHeaderKeys.length > 0 ? (
            <div className="mcp-secret-section">
              <span className="field-label">{t('mcpSkills.mcp.fieldExistingHeaders')}</span>
              <div className="mcp-secret-chips">
                {keptHeaderKeys.map((key) => (
                  <span key={key} className="mcp-secret-chip">
                    <Lock size={11} aria-hidden="true" />
                    <span>{key}</span>
                    <span className="mcp-secret-mask">{'••••'}</span>
                    <button
                      type="button"
                      className="mcp-chip-remove"
                      aria-label={t('mcpSkills.mcp.removeExisting', { key })}
                      onClick={() =>
                        setKeptHeaderKeys((list) => list.filter((item) => item !== key))
                      }
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          ) : null}

          <div className="mcp-secret-section">
            <div className="mcp-secret-head">
              <span className="field-label">{t('mcpSkills.mcp.fieldNewHeaders')}</span>
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={() => setNewHeaderRows((rows) => [...rows, emptyRow(rows.length)])}
              >
                <Plus size={12} aria-hidden="true" />
                <span>{t('mcpSkills.mcp.addEntry')}</span>
              </button>
            </div>
            {newHeaderRows.map((row) => (
              <div key={row.id} className="mcp-kv-row">
                <input
                  type="text"
                  value={row.key}
                  disabled={busy}
                  placeholder={t('mcpSkills.mcp.headerKeyPlaceholder')}
                  onChange={(event) =>
                    setNewHeaderRows((rows) =>
                      rows.map((item) =>
                        item.id === row.id ? { ...item, key: event.target.value } : item,
                      ),
                    )
                  }
                />
                <input
                  type="password"
                  autoComplete="off"
                  value={row.value}
                  disabled={busy}
                  placeholder={t('mcpSkills.mcp.secretPlaceholder')}
                  onChange={(event) =>
                    setNewHeaderRows((rows) =>
                      rows.map((item) =>
                        item.id === row.id ? { ...item, value: event.target.value } : item,
                      ),
                    )
                  }
                />
                <button
                  type="button"
                  className="button button--small button--ghost"
                  aria-label={t('mcpSkills.action.delete')}
                  onClick={() =>
                    setNewHeaderRows((rows) =>
                      rows.length <= 1 ? [emptyRow(0)] : rows.filter((item) => item.id !== row.id),
                    )
                  }
                >
                  <Trash2 size={12} aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        </>
      ) : null}

      <FieldError>{localError}</FieldError>

      <div className="mcp-form-actions">
        <button type="button" className="button button--small button--ghost" onClick={onCancel}>
          {t('mcpSkills.action.cancel')}
        </button>
        <button type="submit" className="button button--small button--primary" disabled={busy}>
          {busy ? t('mcpSkills.action.saving') : t('mcpSkills.action.save')}
        </button>
      </div>
    </form>
  );
}
