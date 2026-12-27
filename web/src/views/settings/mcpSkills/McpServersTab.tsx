import { useCallback, useEffect, useMemo, useState } from 'react';
import { Edit3, FolderGit2, Globe, Lock, Plus, RefreshCw, Shield, Terminal, Trash2 } from 'lucide-react';
import {
  api,
  type McpClient,
  type McpScope,
  type McpServerView,
  type McpSource,
  type UpsertMcpServerInput,
} from '../../../lib/api';
import { EmptyState, FieldError, Spinner } from '../../../components/ui';
import { useT } from '../../../i18n/store';
import { filterMcpServers } from './helpers';
import { McpServerForm } from './McpServerForm';

export function McpServersTab({
  initialServers,
}: {
  initialServers?: McpServerView[];
}) {
  const { t } = useT();
  const [servers, setServers] = useState<McpServerView[]>(initialServers ?? []);
  const [loading, setLoading] = useState(initialServers === undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [scopeFilter, setScopeFilter] = useState<'all' | McpScope>('all');
  const [clientFilter, setClientFilter] = useState<'all' | McpClient>('all');
  const [query, setQuery] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<McpServerView | null>(null);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);

  const loadServers = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await api.mcpServers();
      setServers(response.servers);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('mcpSkills.mcp.error.load'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (initialServers !== undefined) return;
    void loadServers();
  }, [initialServers, loadServers]);

  const visibleServers = useMemo(
    () => filterMcpServers(servers, 'all', query, scopeFilter, clientFilter),
    [servers, query, scopeFilter, clientFilter],
  );

  const handleSave = async (
    source: McpSource,
    name: string,
    input: UpsertMcpServerInput,
  ) => {
    setBusy(true);
    setError('');
    try {
      await api.upsertMcpServer(source, name, input);
      setFormOpen(false);
      setEditing(null);
      await loadServers();
    } finally {
      setBusy(false);
    }
  };

  const handleToggle = async (server: McpServerView) => {
    setBusy(true);
    setError('');
    try {
      await api.upsertMcpServer(server.source, server.name, {
        enabled: !server.enabled,
      });
      await loadServers();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('mcpSkills.mcp.error.save'));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (server: McpServerView) => {
    setBusy(true);
    setError('');
    try {
      await api.deleteMcpServer(server.source, server.name);
      setDeleteTargetId(null);
      await loadServers();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('mcpSkills.mcp.error.delete'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mcp-tab-body" data-testid="mcp-servers-tab">
      <div className="mcp-security-banner">
        <Shield size={14} aria-hidden="true" />
        <span>{t('mcpSkills.mcp.securityNote')}</span>
      </div>

      <div className="mcp-toolbar">
        <div className="segmented mcp-filter-pills" role="group" data-testid="mcp-scope-filter">
          {(
            [
              ['all', 'mcpSkills.scope.all'],
              ['global', 'mcpSkills.scope.global'],
              ['project', 'mcpSkills.scope.project'],
            ] as const
          ).map(([value, labelKey]) => (
            <button
              key={value}
              type="button"
              data-mcp-scope={value}
              className={`segment${scopeFilter === value ? ' segment--active' : ''}`}
              onClick={() => setScopeFilter(value)}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>

        <div className="segmented mcp-filter-pills" role="group" data-testid="mcp-client-filter">
          {(
            [
              ['all', 'mcpSkills.client.all'],
              ['codex', 'mcpSkills.client.codex'],
              ['claude', 'mcpSkills.client.claude'],
              ['agy', 'mcpSkills.client.agy'],
            ] as const
          ).map(([value, labelKey]) => (
            <button
              key={value}
              type="button"
              data-mcp-client={value}
              className={`segment${clientFilter === value ? ' segment--active' : ''}`}
              onClick={() => setClientFilter(value)}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>

        <input
          type="search"
          className="settings-text-input mcp-search-input"
          value={query}
          placeholder={t('mcpSkills.mcp.searchPlaceholder')}
          aria-label={t('mcpSkills.mcp.searchPlaceholder')}
          onChange={(event) => setQuery(event.target.value)}
        />

        <div className="mcp-toolbar-actions">
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={loading || busy}
            onClick={() => void loadServers()}
          >
            <RefreshCw size={13} aria-hidden="true" />
            <span>{t('mcpSkills.action.refresh')}</span>
          </button>
          <button
            type="button"
            className="button button--small button--primary"
            disabled={busy}
            onClick={() => {
              setEditing(null);
              setFormOpen(true);
            }}
          >
            <Plus size={13} aria-hidden="true" />
            <span>{t('mcpSkills.action.addServer')}</span>
          </button>
        </div>
      </div>

      <FieldError>{error}</FieldError>

      {formOpen ? (
        <McpServerForm
          key={editing?.id ?? 'new'}
          editing={editing}
          busy={busy}
          onSave={handleSave}
          onCancel={() => {
            setFormOpen(false);
            setEditing(null);
          }}
        />
      ) : null}

      {loading ? (
        <div className="mcp-loading-row">
          <Spinner size={14} />
          <span>{t('mcpSkills.mcp.loading')}</span>
        </div>
      ) : visibleServers.length === 0 ? (
        <EmptyState>
          {servers.length === 0 ? t('mcpSkills.mcp.empty') : t('mcpSkills.mcp.emptyMatch')}
        </EmptyState>
      ) : (
        <div className="mcp-server-list">
          {visibleServers.map((server) => (
            <article
              key={server.id}
              className={`mcp-server-card${server.enabled ? '' : ' mcp-server-card--disabled'}`}
              data-mcp-server={server.id}
            >
              <div className="mcp-server-head">
                <div className="mcp-server-title-row">
                  <span className="mcp-server-name">{server.name}</span>
                  <span
                    className={`mcp-scope-badge mcp-scope-badge--${server.scope ?? 'global'}`}
                    data-mcp-scope-badge={server.scope ?? 'global'}
                  >
                    {(server.scope ?? 'global') === 'project' ? (
                      <FolderGit2 size={10} aria-hidden="true" />
                    ) : (
                      <Globe size={10} aria-hidden="true" />
                    )}
                    <span>
                      {(server.scope ?? 'global') === 'project'
                        ? t('mcpSkills.scope.projectLabel', {
                            name: server.workspaceName ?? server.workspaceId ?? '',
                          })
                        : t('mcpSkills.scope.global')}
                    </span>
                  </span>
                  {(server.clients ?? [server.source]).map((client) => (
                    <span
                      key={client}
                      className={`mcp-source-badge mcp-source-badge--${client}`}
                      data-mcp-client-badge={client}
                    >
                      {t(
                        client === 'codex'
                          ? 'mcpSkills.client.codex'
                          : client === 'claude'
                            ? 'mcpSkills.client.claude'
                            : 'mcpSkills.client.agy',
                      )}
                    </span>
                  ))}
                  {server.readOnly ? (
                    <span
                      className="mcp-transport-badge"
                      title={t('mcpSkills.mcp.readOnlyHint')}
                    >
                      {t('mcpSkills.mcp.readOnlyBadge')}
                    </span>
                  ) : null}
                  <span className="mcp-transport-badge">
                    {server.transport === 'stdio' ? (
                      <Terminal size={11} aria-hidden="true" />
                    ) : (
                      <Globe size={11} aria-hidden="true" />
                    )}
                    <span>
                      {server.transport === 'stdio'
                        ? t('mcpSkills.mcp.transportStdio')
                        : server.transport === 'sse'
                          ? t('mcpSkills.mcp.transportSse')
                          : t('mcpSkills.mcp.transportHttp')}
                    </span>
                  </span>
                </div>

                <div className="mcp-server-actions">
                  <button
                    type="button"
                    className={`button button--small ${
                      server.enabled ? 'button--ghost' : 'button--secondary'
                    }`}
                    disabled={busy || Boolean(server.readOnly)}
                    aria-label={t('mcpSkills.action.toggleEnable')}
                    onClick={() => void handleToggle(server)}
                  >
                    {server.enabled ? t('mcpSkills.action.enable') : t('mcpSkills.action.disable')}
                  </button>
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    disabled={busy || Boolean(server.readOnly)}
                    onClick={() => {
                      setEditing(server);
                      setFormOpen(true);
                    }}
                  >
                    <Edit3 size={12} aria-hidden="true" />
                    <span>{t('mcpSkills.action.edit')}</span>
                  </button>
                  <button
                    type="button"
                    className="button button--small button--ghost mcp-danger-btn"
                    disabled={busy || Boolean(server.readOnly)}
                    onClick={() =>
                      setDeleteTargetId((cur) => (cur === server.id ? null : server.id))
                    }
                  >
                    <Trash2 size={12} aria-hidden="true" />
                    <span>{t('mcpSkills.action.delete')}</span>
                  </button>
                </div>
              </div>

              <div className="mcp-server-endpoint">
                {server.command ? (
                  <code>
                    {[server.command, ...server.args].join(' ')}
                  </code>
                ) : server.url ? (
                  <code>{server.url}</code>
                ) : null}
              </div>

              <div className="mcp-secret-row">
                {server.envKeys.length === 0 && server.headerKeys.length === 0 ? (
                  <span className="mcp-muted-note">{t('mcpSkills.mcp.noSecrets')}</span>
                ) : (
                  <div className="mcp-secret-chips">
                    {server.envKeys.map((entry) => (
                      <span
                        key={`env:${entry.key}`}
                        className="mcp-secret-chip"
                        title={t('mcpSkills.mcp.envKeysLabel')}
                      >
                        <Lock size={11} aria-hidden="true" />
                        <span>{entry.key}</span>
                        <span className="mcp-secret-mask">{entry.masked}</span>
                      </span>
                    ))}
                    {server.headerKeys.map((entry) => (
                      <span
                        key={`hdr:${entry.key}`}
                        className="mcp-secret-chip mcp-secret-chip--header"
                        title={t('mcpSkills.mcp.headerKeysLabel')}
                      >
                        <Lock size={11} aria-hidden="true" />
                        <span>{entry.key}</span>
                        <span className="mcp-secret-mask">{entry.masked}</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {deleteTargetId === server.id ? (
                <div className="user-inline-form">
                  <span>{t('mcpSkills.mcp.deleteConfirm', { name: server.name })}</span>
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    onClick={() => setDeleteTargetId(null)}
                  >
                    {t('mcpSkills.action.cancel')}
                  </button>
                  <button
                    type="button"
                    className="button button--small button--danger"
                    disabled={busy}
                    onClick={() => void handleDelete(server)}
                  >
                    {t('mcpSkills.action.confirmDelete')}
                  </button>
                </div>
              ) : null}
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
