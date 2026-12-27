import * as React from 'react';
import { useEffect, useState } from 'react';
import { FolderGit2, RefreshCw, Sparkles, Terminal } from 'lucide-react';
import {
  api,
  ApiError,
  type LogicalProject,
  type PmCapabilities,
  type PmMode,
  type ProjectPmConfig,
} from '../../lib/api';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';

export interface PlanSettingsBarProps {
  projects: readonly LogicalProject[];
  projectId: string;
  onSelectProject: (projectId: string) => void;
  config: ProjectPmConfig | null;
  capabilities: PmCapabilities | null;
  detectedGithubRepo?: string | null;
  onConfigSaved: (next: ProjectPmConfig) => void;
  onReload: () => void;
  onOpenTemplates?: () => void;
  headerActions?: React.ReactNode;
}

function errMsg(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export function PlanSettingsBar({
  projects,
  projectId,
  onSelectProject,
  config,
  capabilities,
  detectedGithubRepo = null,
  onConfigSaved,
  onReload,
  onOpenTemplates,
  headerActions,
}: PlanSettingsBarProps) {
  const { t } = useT();
  const [mode, setMode] = useState<PmMode>(config?.mode ?? 'markdown');
  const [githubRepo, setGithubRepo] = useState(config?.githubRepo ?? '');
  const [projectNum, setProjectNum] = useState(
    config?.githubProjectNumber !== null && config?.githubProjectNumber !== undefined
      ? String(config.githubProjectNumber)
      : '',
  );
  const [syncGitHubBoard, setSyncGitHubBoard] = useState(Boolean(config?.syncGitHubBoard));
  const [saving, setSaving] = useState(false);
  const [busyAction, setBusyAction] = useState<'bootstrap' | 'skills' | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    setMode(config?.mode ?? 'markdown');
    setGithubRepo(config?.githubRepo ?? '');
    setProjectNum(
      config?.githubProjectNumber !== null && config?.githubProjectNumber !== undefined
        ? String(config.githubProjectNumber)
        : '',
    );
    setSyncGitHubBoard(Boolean(config?.syncGitHubBoard));
  }, [config]);

  const handleSave = async (): Promise<boolean> => {
    if (!projectId) return false;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const parsedNum = projectNum.trim() ? Number.parseInt(projectNum.trim(), 10) : null;
      const res = await api.updatePmConfig(projectId, {
        mode,
        githubRepo: githubRepo.trim() || null,
        githubProjectNumber: Number.isFinite(parsedNum) ? parsedNum : null,
        syncGitHubBoard,
      });
      onConfigSaved(res.config);
      setNotice(t('pm.settings.savedNotice'));
      return true;
    } catch (cause) {
      setError(errMsg(cause, t('pm.error.save')));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const baseMode = config?.mode ?? 'markdown';
  const baseRepo = (config?.githubRepo ?? '').trim();
  const baseNum =
    config?.githubProjectNumber !== null && config?.githubProjectNumber !== undefined
      ? String(config.githubProjectNumber)
      : '';
  const baseSync = Boolean(config?.syncGitHubBoard);
  const isDirty =
    Boolean(projectId) &&
    (mode !== baseMode ||
      githubRepo.trim() !== baseRepo ||
      projectNum.trim() !== baseNum ||
      syncGitHubBoard !== baseSync);

  const handleReloadClick = async () => {
    if (!projectId) return;
    if (isDirty) {
      const saved = await handleSave();
      if (!saved) return;
    }
    onReload();
  };

  const handleBootstrap = async () => {
    if (!projectId) return;
    setBusyAction('bootstrap');
    setError('');
    setNotice('');
    try {
      const res = await api.pmBootstrap(projectId, {
        mode,
        dryRun: false,
        includeGitHubTemplates: mode === 'github',
      });
      const created = res.result.files.filter((f) => f.action === 'created').length;
      const skipped = res.result.files.filter((f) => f.action === 'skipped_exists').length;
      setNotice(t('pm.settings.bootstrapSummary', { created, skipped }));
      onReload();
    } catch (cause) {
      setError(errMsg(cause, t('pm.error.save')));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncSkills = async () => {
    if (!projectId) return;
    setBusyAction('skills');
    setError('');
    setNotice('');
    try {
      const res = await api.pmSyncSkills(projectId, { targets: ['agents', 'claude'] });
      const created = res.files.filter((f) => f.action === 'created').length;
      const skipped = res.files.filter((f) => f.action === 'skipped_exists').length;
      setNotice(t('pm.settings.skillsSummary', { created, skipped }));
    } catch (cause) {
      setError(errMsg(cause, t('pm.error.save')));
    } finally {
      setBusyAction(null);
    }
  };

  const gh = capabilities?.github;

  return (
    <section className="plan-settings-bar" data-testid="plan-settings-bar">
      <div className="plan-settings-row">
        <label className="plan-settings-field">
          <span>{t('pm.settings.project')}</span>
          <select
            aria-label={t('pm.settings.project')}
            value={projectId}
            disabled={projects.length === 0}
            onChange={(event) => onSelectProject(event.target.value)}
          >
            {projects.length === 0 ? (
              <option value="">{t('pm.settings.noProjects')}</option>
            ) : (
              projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))
            )}
          </select>
        </label>

        <label className="plan-settings-field">
          <span>{t('pm.settings.mode')}</span>
          <select
            aria-label={t('pm.settings.mode')}
            value={mode}
            onChange={(event) => {
              const nextMode = event.target.value as PmMode;
              setMode(nextMode);
              if (nextMode === 'github') {
                setSyncGitHubBoard(true);
                if (!githubRepo.trim() && detectedGithubRepo) {
                  setGithubRepo(detectedGithubRepo);
                }
              }
            }}
          >
            <option value="markdown">{t('pm.settings.modeMarkdown')}</option>
            <option value="github">{t('pm.settings.modeGitHub')}</option>
          </select>
        </label>

        {mode === 'github' ? (
          <>
            <label className="plan-settings-field">
              <span>{t('pm.settings.githubRepo')}</span>
              <input
                type="text"
                placeholder={detectedGithubRepo || t('pm.settings.githubRepoPlaceholder')}
                value={githubRepo}
                onChange={(event) => setGithubRepo(event.target.value)}
              />
            </label>
            <label className="plan-settings-field plan-settings-field--num">
              <span>{t('pm.settings.githubProject')}</span>
              <input
                type="number"
                min={1}
                placeholder="1"
                value={projectNum}
                onChange={(event) => setProjectNum(event.target.value)}
              />
            </label>
            <label className="plan-settings-toggle" data-testid="plan-settings-sync-gh-toggle">
              <input
                type="checkbox"
                role="switch"
                checked={syncGitHubBoard}
                onChange={(event) => setSyncGitHubBoard(event.target.checked)}
              />
              <span>{t('pm.settings.syncGitHubBoard')}</span>
            </label>
          </>
        ) : null}

        <div className="plan-settings-actions">
          <button
            type="button"
            className="button button--small button--accent"
            disabled={!projectId || saving}
            onClick={() => void handleSave()}
          >
            {saving ? <Spinner size={12} /> : null}
            <span>{t('pm.settings.save')}</span>
          </button>

          <button
            type="button"
            className="button button--small button--ghost"
            disabled={!projectId || busyAction !== null}
            onClick={() => void handleBootstrap()}
          >
            <FolderGit2 size={12} aria-hidden="true" />
            <span>{t('pm.settings.bootstrap')}</span>
          </button>

          {onOpenTemplates ? (
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={!projectId || busyAction !== null}
              onClick={onOpenTemplates}
            >
              <Sparkles size={12} aria-hidden="true" />
              <span>{t('pm.templates.open')}</span>
            </button>
          ) : null}

          <button
            type="button"
            className="button button--small button--ghost"
            disabled={!projectId || busyAction !== null}
            onClick={() => void handleSyncSkills()}
          >
            <Sparkles size={12} aria-hidden="true" />
            <span>{t('pm.settings.syncSkills')}</span>
          </button>

          <button
            type="button"
            className="button button--small button--ghost"
            disabled={!projectId || saving}
            onClick={() => void handleReloadClick()}
          >
            <RefreshCw size={12} aria-hidden="true" />
            <span>{t('pm.actions.refresh')}</span>
          </button>

          {headerActions}
        </div>
      </div>

      {gh ? (
        <div
          className={`plan-gh-badge ${
            gh.available && gh.authenticated && gh.missingScopes.length === 0
              ? 'plan-gh-badge--ok'
              : 'plan-gh-badge--warn'
          }`}
        >
          <Terminal size={12} aria-hidden="true" />
          <span>
            {gh.available && gh.authenticated
              ? t('pm.settings.ghReady', {
                  version: gh.version ?? '?',
                  sub: gh.supportsSubIssues
                    ? t('pm.settings.ghSubSupported')
                    : t('pm.settings.ghSubUnsupported'),
                  login: gh.login ?? 'gh',
                })
              : gh.warning || t('pm.settings.ghMissing')}
          </span>
          {gh.remediationCommand ? (
            <code>{t('pm.settings.remediation', { command: gh.remediationCommand })}</code>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <div className="plan-alert plan-alert--error" role="alert">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="plan-alert plan-alert--notice" role="status">
          {notice}
        </div>
      ) : null}
    </section>
  );
}
