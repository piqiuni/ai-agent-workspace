import { useCallback, useEffect, useMemo, useState } from 'react';
import { FolderGit2, Globe, Plus, RefreshCw, Shield } from 'lucide-react';
import {
  api,
  type SkillClient,
  type SkillDetail,
  type SkillScope,
  type SkillSummary,
  type VerifiedLocalWorkspaceSummary,
} from '../../../lib/api';
import { EmptyState, FieldError, Spinner } from '../../../components/ui';
import { useT } from '../../../i18n/store';
import { filterSkills, formatByteSize, skillKey } from './helpers';
import { SkillEditorPane, type CreateSkillDraftPayload } from './SkillEditorPane';

export function SkillsManagerTab({
  initialSkills,
  initialWorkspaces,
  initialSelected,
}: {
  initialSkills?: SkillSummary[];
  initialWorkspaces?: VerifiedLocalWorkspaceSummary[];
  initialSelected?: SkillDetail | null;
}) {
  const { t } = useT();
  const [skills, setSkills] = useState<SkillSummary[]>(initialSkills ?? []);
  const [workspaces, setWorkspaces] = useState<VerifiedLocalWorkspaceSummary[]>(
    initialWorkspaces ?? [],
  );
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>(
    initialWorkspaces?.[0]?.id ?? '',
  );
  const [scopeFilter, setScopeFilter] = useState<'all' | SkillScope>('all');
  const [clientFilter, setClientFilter] = useState<'all' | SkillClient>('all');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(initialSkills === undefined);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<SkillDetail | null>(initialSelected ?? null);
  const [creating, setCreating] = useState(false);

  const loadSkills = useCallback(
    async (workspaceId?: string) => {
      setLoading(true);
      setError('');
      try {
        const response = await api.skills(
          workspaceId ? { workspaceId } : undefined,
        );
        setSkills(response.skills);
        setWorkspaces(response.workspaces);
        if (!workspaceId && response.workspaces.length > 0 && !activeWorkspaceId) {
          const firstId = response.workspaces[0]!.id;
          setActiveWorkspaceId(firstId);
          const withProject = await api.skills({ workspaceId: firstId });
          setSkills(withProject.skills);
          setWorkspaces(withProject.workspaces);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : t('mcpSkills.skills.error.load'));
      } finally {
        setLoading(false);
      }
    },
    [activeWorkspaceId, t],
  );

  useEffect(() => {
    if (initialSkills !== undefined) return;
    void loadSkills(activeWorkspaceId || undefined);
  }, [initialSkills, activeWorkspaceId, loadSkills]);

  const visibleSkills = useMemo(
    () => filterSkills(skills, scopeFilter, query, clientFilter),
    [skills, scopeFilter, query, clientFilter],
  );

  const selectSkill = async (item: SkillSummary) => {
    setCreating(false);
    setLoadingDetail(true);
    setError('');
    try {
      const response = await api.skill(
        item.scope,
        item.source,
        item.id,
        item.workspaceId ? { workspaceId: item.workspaceId } : undefined,
      );
      setSelected(response.skill);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('mcpSkills.skills.error.read'));
    } finally {
      setLoadingDetail(false);
    }
  };

  const handleCreateSkill = async (payload: CreateSkillDraftPayload) => {
    setBusy(true);
    setError('');
    try {
      const response = await api.upsertSkill(payload.scope, payload.source, payload.id, {
        content: payload.content,
        enabled: true,
        workspaceId: payload.scope === 'project' ? activeWorkspaceId : undefined,
      });
      setCreating(false);
      setSelected(response.skill);
      await loadSkills(activeWorkspaceId || undefined);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveEdit = async (skill: SkillDetail, content: string) => {
    setBusy(true);
    setError('');
    try {
      const response = await api.upsertSkill(skill.scope, skill.source, skill.id, {
        content,
        workspaceId: skill.workspaceId ?? undefined,
      });
      setSelected(response.skill);
      await loadSkills(activeWorkspaceId || undefined);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleEnabled = async (skill: SkillDetail) => {
    setBusy(true);
    setError('');
    try {
      const response = await api.upsertSkill(skill.scope, skill.source, skill.id, {
        enabled: !skill.enabled,
        workspaceId: skill.workspaceId ?? undefined,
      });
      setSelected(response.skill);
      await loadSkills(activeWorkspaceId || undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('mcpSkills.skills.error.save'));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSkill = async (skill: SkillDetail) => {
    setBusy(true);
    setError('');
    try {
      await api.deleteSkill(
        skill.scope,
        skill.source,
        skill.id,
        skill.workspaceId ? { workspaceId: skill.workspaceId } : undefined,
      );
      setSelected(null);
      await loadSkills(activeWorkspaceId || undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('mcpSkills.skills.error.delete'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mcp-tab-body" data-testid="skills-manager-tab">
      <div className="mcp-security-banner">
        <Shield size={14} aria-hidden="true" />
        <span>{t('mcpSkills.skills.securityNote')}</span>
      </div>

      <div className="mcp-toolbar">
        <div className="segmented mcp-filter-pills" role="group" data-testid="skills-scope-filter">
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
              data-skill-scope={value}
              className={`segment${scopeFilter === value ? ' segment--active' : ''}`}
              onClick={() => setScopeFilter(value)}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>

        <div className="segmented mcp-filter-pills" role="group" data-testid="skills-client-filter">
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
              data-skill-client={value}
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
          placeholder={t('mcpSkills.skills.searchPlaceholder')}
          aria-label={t('mcpSkills.skills.searchPlaceholder')}
          onChange={(event) => setQuery(event.target.value)}
        />

        <div className="mcp-toolbar-actions">
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={loading || busy}
            onClick={() => void loadSkills(activeWorkspaceId || undefined)}
          >
            <RefreshCw size={13} aria-hidden="true" />
            <span>{t('mcpSkills.action.refresh')}</span>
          </button>
          <button
            type="button"
            className="button button--small button--primary"
            disabled={busy}
            onClick={() => setCreating(true)}
          >
            <Plus size={13} aria-hidden="true" />
            <span>{t('mcpSkills.skills.actionNew')}</span>
          </button>
        </div>
      </div>

      <div className="skill-workspace-bar">
        <label className="skill-workspace-picker">
          <span className="field-label">{t('mcpSkills.skills.workspaceLabel')}</span>
          <select
            className="settings-select"
            value={activeWorkspaceId}
            disabled={loading || busy}
            onChange={(event) => {
              const nextId = event.target.value;
              setActiveWorkspaceId(nextId);
              setSelected(null);
            }}
          >
            <option value="">{t('mcpSkills.skills.workspaceNone')}</option>
            {workspaces.map((ws) => (
              <option key={ws.id} value={ws.id}>
                {ws.label}
              </option>
            ))}
          </select>
        </label>
        {workspaces.length === 0 ? (
          <span className="mcp-muted-note">{t('mcpSkills.skills.workspaceEmptyHint')}</span>
        ) : null}
      </div>

      <FieldError>{error}</FieldError>

      <div className="skills-split">
        <div className="skills-list-pane">
          {loading ? (
            <div className="mcp-loading-row">
              <Spinner size={14} />
              <span>{t('mcpSkills.skills.loading')}</span>
            </div>
          ) : visibleSkills.length === 0 ? (
            <EmptyState>
              {skills.length === 0 ? t('mcpSkills.skills.empty') : t('mcpSkills.skills.emptyMatch')}
            </EmptyState>
          ) : (
            <div className="skills-card-list">
              {visibleSkills.map((item) => {
                const key = skillKey(item);
                const isSelected = selected !== null && skillKey(selected) === key;
                return (
                  <button
                    key={key}
                    type="button"
                    className={`skill-list-card${isSelected ? ' skill-list-card--active' : ''}${
                      item.enabled ? '' : ' skill-list-card--disabled'
                    }`}
                    data-skill-item={item.id}
                    onClick={() => void selectSkill(item)}
                  >
                    <div className="skill-list-card-head">
                      <span className="skill-list-name">{item.name}</span>
                      <span
                        className={`skill-state-pill${
                          item.enabled ? ' skill-state-pill--on' : ' skill-state-pill--off'
                        }`}
                      >
                        {item.enabled ? t('mcpSkills.action.enable') : t('mcpSkills.action.disable')}
                      </span>
                    </div>
                    <div className="skill-list-meta">
                      <span
                        className={`mcp-scope-badge mcp-scope-badge--${item.scope}`}
                        data-skill-scope-badge={item.scope}
                      >
                        {item.scope === 'project' ? (
                          <FolderGit2 size={10} aria-hidden="true" />
                        ) : (
                          <Globe size={10} aria-hidden="true" />
                        )}
                        <span>
                          {item.scope === 'project'
                            ? t('mcpSkills.scope.projectLabel', {
                                name: item.workspaceName ?? item.workspaceId ?? '',
                              })
                            : t('mcpSkills.scope.global')}
                        </span>
                      </span>
                      {(
                        item.clients ??
                        (item.source === 'agents' ? ['codex', 'claude', 'agy'] : [item.source])
                      ).map((client) => (
                        <span
                          key={client}
                          className={`mcp-source-badge mcp-source-badge--${client}`}
                          data-skill-client-badge={client}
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
                      <span className="skill-list-id">{item.id}</span>
                      <span className="skill-size-meter">{formatByteSize(item.bytes)}</span>
                    </div>
                    {item.description || item.preview ? (
                      <p className="skill-list-desc">{item.description || item.preview}</p>
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <SkillEditorPane
          key={creating ? 'create' : selected ? skillKey(selected) : 'empty'}
          creating={creating}
          loadingDetail={loadingDetail}
          selected={selected}
          busy={busy}
          activeWorkspaceId={activeWorkspaceId}
          workspaces={workspaces}
          onCancelCreate={() => setCreating(false)}
          onCreateSkill={handleCreateSkill}
          onSaveEdit={handleSaveEdit}
          onToggleEnabled={handleToggleEnabled}
          onDeleteSkill={handleDeleteSkill}
        />
      </div>
    </div>
  );
}
