import * as React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { FolderGit2, GitBranch, Lock, RefreshCw, Scissors, Trash2 } from 'lucide-react';
import {
  api,
  ApiError,
  type GitWorktreeEntry,
  type GitWorktreeSettings,
  type Host,
  type LogicalProject,
} from '../../lib/api';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

const DEFAULT_PREFS: GitWorktreeSettings = {
  branchPrefix: 'sovrel/',
  worktreeBaseDir: '',
  defaultBaseBranch: '',
  autoFetchOnOpen: false,
  autoPruneMerged: false,
  postCreateHook: '',
};

export interface GitWorktreesPanelProps {
  hosts: Host[];
  logicalProjects: LogicalProject[];
  initialSettings?: GitWorktreeSettings;
  initialWorktrees?: GitWorktreeEntry[];
  autoLoad?: boolean;
}

function errMsg(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export function GitWorktreesPanel({
  hosts,
  logicalProjects,
  initialSettings,
  initialWorktrees,
  autoLoad = true,
}: GitWorktreesPanelProps) {
  const { t } = useT();
  const gitHosts = useMemo(
    () => hosts.filter((h) => h.kind === 'local' || h.kind === 'ssh'),
    [hosts],
  );
  const [settings, setSettings] = useState<GitWorktreeSettings>(initialSettings ?? DEFAULT_PREFS);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [prefsNotice, setPrefsNotice] = useState('');
  const [prefsError, setPrefsError] = useState('');

  const [selectedHostId, setSelectedHostId] = useState<string>(() => gitHosts[0]?.id ?? '');
  const hostWorkspaces = useMemo(() => {
    const out: string[] = [];
    for (const lp of logicalProjects) {
      for (const ws of lp.workspaces) {
        if (ws.hostId === selectedHostId && ws.cwd) out.push(ws.cwd);
      }
    }
    return [...new Set(out)];
  }, [logicalProjects, selectedHostId]);

  const [cwdInput, setCwdInput] = useState<string>('');
  const [repoRoot, setRepoRoot] = useState<string | null>(null);
  const [repos, setRepos] = useState<Array<{ repoRoot: string; worktrees: GitWorktreeEntry[]; error?: string }>>([]);
  const [worktrees, setWorktrees] = useState<GitWorktreeEntry[]>(initialWorktrees ?? []);
  const [loadingWt, setLoadingWt] = useState(false);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [pruning, setPruning] = useState(false);
  const [wtNotice, setWtNotice] = useState('');
  const [wtError, setWtError] = useState('');

  useEffect(() => {
    if (!selectedHostId && gitHosts.length > 0) {
      setSelectedHostId(gitHosts[0]!.id);
    }
  }, [gitHosts, selectedHostId]);

  useEffect(() => {
    if (!autoLoad || initialSettings) return;
    let active = true;
    void api
      .gitWorktreeSettings()
      .then((res) => {
        if (active) setSettings(res.settings);
      })
      .catch(() => {
        /* retain defaults cleanly */
      });
    return () => {
      active = false;
    };
  }, [autoLoad, initialSettings]);

  const loadWorktrees = useCallback(async (hostId: string, cwd?: string) => {
    if (!hostId) return;
    setLoadingWt(true);
    setWtError('');
    setWtNotice('');
    try {
      const cleanCwd = cwd?.trim();
      const res = await api.gitWorktrees(hostId, cleanCwd || undefined);
      setRepoRoot(cleanCwd ? res.repoRoot : null);
      setRepos(res.repos ?? (res.repoRoot ? [{ repoRoot: res.repoRoot, worktrees: res.worktrees }] : []));
      setWorktrees(res.worktrees);
    } catch (cause) {
      setRepos([]);
      setWorktrees([]);
      setWtError(errMsg(cause, t('settings.gitWorktrees.error.load')));
    } finally {
      setLoadingWt(false);
    }
  }, [t]);

  useEffect(() => {
    if (!autoLoad || initialWorktrees || !selectedHostId) return;
    void loadWorktrees(selectedHostId, cwdInput || undefined);
  }, [autoLoad, initialWorktrees, selectedHostId, loadWorktrees]);

  const handleSavePrefs = async (event: React.FormEvent) => {
    event.preventDefault();
    setSavingPrefs(true);
    setPrefsError('');
    setPrefsNotice('');
    try {
      const res = await api.updateGitWorktreeSettings(settings);
      setSettings(res.settings);
      setPrefsNotice(t('settings.gitWorktrees.savedNotice'));
    } catch (cause) {
      setPrefsError(errMsg(cause, t('settings.gitWorktrees.error.save')));
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleRemove = async (entry: GitWorktreeEntry, force: boolean, repoCwd?: string) => {
    const targetCwd = (repoCwd ?? cwdInput).trim() || entry.path;
    if (!selectedHostId || !targetCwd || entry.isMain) return;
    setBusyPath(entry.path);
    setWtError('');
    setWtNotice('');
    try {
      await api.gitRemoveWorktree(selectedHostId, {
        cwd: targetCwd,
        worktreePath: entry.path,
        force,
      });
      setWtNotice(t('settings.gitWorktrees.removedNotice', { path: entry.path }));
      await loadWorktrees(selectedHostId, cwdInput || undefined);
    } catch (cause) {
      setWtError(errMsg(cause, t('settings.gitWorktrees.error.remove')));
    } finally {
      setBusyPath(null);
    }
  };

  const handlePrune = async (repoCwd?: string) => {
    const targetCwd = (repoCwd ?? cwdInput).trim() || repoRoot || repos[0]?.repoRoot || '';
    if (!selectedHostId || !targetCwd) return;
    setPruning(true);
    setWtError('');
    setWtNotice('');
    try {
      const res = await api.gitPruneWorktrees(selectedHostId, targetCwd);
      setWtNotice(res.output || t('settings.gitWorktrees.prunedNotice'));
      await loadWorktrees(selectedHostId, cwdInput || undefined);
    } catch (cause) {
      setWtError(errMsg(cause, t('settings.gitWorktrees.error.prune')));
    } finally {
      setPruning(false);
    }
  };

  return (
    <>
      <section className="settings-section" data-settings-section="git-preferences">
        <div className="settings-section-head">
          <GitBranch size={14} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.gitWorktrees.prefsHeading')}</h3>
        </div>

        <form className="git-wt-form" onSubmit={(e) => void handleSavePrefs(e)}>
          <div className="git-wt-grid">
            <label className="git-wt-field">
              <span>{t('settings.gitWorktrees.branchPrefix')}</span>
              <input
                type="text"
                value={settings.branchPrefix}
                placeholder={t('settings.gitWorktrees.branchPrefixPlaceholder')}
                onChange={(e) => setSettings((s) => ({ ...s, branchPrefix: e.target.value }))}
              />
            </label>
            <label className="git-wt-field">
              <span>{t('settings.gitWorktrees.defaultBaseBranch')}</span>
              <input
                type="text"
                value={settings.defaultBaseBranch}
                placeholder={t('settings.gitWorktrees.defaultBaseBranchPlaceholder')}
                onChange={(e) => setSettings((s) => ({ ...s, defaultBaseBranch: e.target.value }))}
              />
            </label>
          </div>

          <label className="git-wt-field">
            <span>{t('settings.gitWorktrees.worktreeBaseDir')}</span>
            <input
              type="text"
              value={settings.worktreeBaseDir}
              placeholder={t('settings.gitWorktrees.worktreeBaseDirPlaceholder')}
              onChange={(e) => setSettings((s) => ({ ...s, worktreeBaseDir: e.target.value }))}
            />
          </label>

          <label className="git-wt-field">
            <span>{t('settings.gitWorktrees.postCreateHook')}</span>
            <input
              type="text"
              value={settings.postCreateHook}
              placeholder={t('settings.gitWorktrees.postCreateHookPlaceholder')}
              onChange={(e) => setSettings((s) => ({ ...s, postCreateHook: e.target.value }))}
            />
          </label>

          <div className="git-wt-toggles">
            <label className="git-wt-check">
              <input
                type="checkbox"
                checked={settings.autoFetchOnOpen}
                onChange={(e) => setSettings((s) => ({ ...s, autoFetchOnOpen: e.target.checked }))}
              />
              <span>{t('settings.gitWorktrees.autoFetchOnOpen')}</span>
            </label>
            <label className="git-wt-check">
              <input
                type="checkbox"
                checked={settings.autoPruneMerged}
                onChange={(e) => setSettings((s) => ({ ...s, autoPruneMerged: e.target.checked }))}
              />
              <span>{t('settings.gitWorktrees.autoPruneMerged')}</span>
            </label>
          </div>

          {prefsError ? <div className="git-wt-error" role="alert">{prefsError}</div> : null}
          {prefsNotice ? <div className="git-wt-notice" role="status">{prefsNotice}</div> : null}

          <div className="git-wt-actions">
            <button type="submit" className="button button--accent button--small" disabled={savingPrefs}>
              {savingPrefs ? <Spinner size={12} /> : null}
              <span>{t('common.action.save')}</span>
            </button>
          </div>
        </form>
      </section>

      <section className="settings-section" data-settings-section="worktrees-manager">
        <div className="settings-section-head">
          <FolderGit2 size={14} aria-hidden="true" />
          <h3 className="settings-section-title">{t('settings.gitWorktrees.managerHeading')}</h3>
        </div>

        <div className="git-wt-toolbar">
          <select
            aria-label={t('settings.gitWorktrees.hostLabel')}
            disabled={!gitHosts.length}
            value={selectedHostId}
            onChange={(e) => {
              setSelectedHostId(e.target.value);
              setCwdInput('');
            }}
          >
            {!gitHosts.length && <option value="">{t('settings.hosts.empty')}</option>}
            {gitHosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.name} ({h.kind})
              </option>
            ))}
          </select>

          <input
            type="text"
            aria-label={t('settings.gitWorktrees.cwdLabel')}
            value={cwdInput}
            placeholder={t('settings.gitWorktrees.cwdPlaceholder')}
            onChange={(e) => setCwdInput(e.target.value)}
          />

          <button
            type="button"
            className="button button--ghost button--small"
            disabled={loadingWt || !selectedHostId}
            onClick={() => {
              setCwdInput('');
              void loadWorktrees(selectedHostId);
            }}
          >
            {loadingWt ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
            <span>{t('settings.gitWorktrees.allReposBtn')}</span>
          </button>

          <button
            type="button"
            className="button button--ghost button--small"
            disabled={pruning || !selectedHostId || (!cwdInput.trim() && !repoRoot && repos.length === 0)}
            onClick={() => void handlePrune()}
          >
            <Scissors size={12} aria-hidden="true" />
            <span>{t('settings.gitWorktrees.prune')}</span>
          </button>
        </div>

        <p className="accounts-note">
          {t('settings.gitWorktrees.allReposHint')}
          {repos.length > 0 ? ` · ${t('settings.gitWorktrees.repoCount', { count: repos.length })}` : ''}
        </p>

        {hostWorkspaces.length > 0 ? (
          <div className="git-wt-ws-chips">
            {hostWorkspaces.map((wsPath) => (
              <button
                key={wsPath}
                type="button"
                className={`git-wt-ws-chip${cwdInput === wsPath ? ' is-selected' : ''}`}
                onClick={() => {
                  setCwdInput(wsPath);
                  void loadWorktrees(selectedHostId, wsPath);
                }}
              >
                {wsPath}
              </button>
            ))}
          </div>
        ) : null}

        {repoRoot ? (
          <p className="git-wt-root">
            {t('settings.gitWorktrees.repoRoot', { path: repoRoot })}
          </p>
        ) : null}

        {wtError ? <div className="git-wt-error" role="alert">{wtError}</div> : null}
        {wtNotice ? <div className="git-wt-notice" role="status">{wtNotice}</div> : null}

        {worktrees.length === 0 && repos.length === 0 ? (
          <p className="git-wt-empty">{t('settings.gitWorktrees.noReposFound')}</p>
        ) : repos.length > 1 ? (
          <div className="git-wt-repos" data-testid="git-worktrees-repos">
            {repos.map((group) => (
              <div key={group.repoRoot} className="git-wt-repo-group" data-repo-root={group.repoRoot}>
                <p className="git-wt-root">
                  {t('settings.gitWorktrees.repoRoot', { path: group.repoRoot })}
                </p>
                {group.error ? <div className="git-wt-error" role="alert">{group.error}</div> : null}
                <div className="git-wt-list">
                  {group.worktrees.map((wt) => (
                    <div key={wt.path} className="git-wt-row" data-worktree-path={wt.path}>
                      <div className="git-wt-row__main">
                        <div className="git-wt-row__top">
                          <strong data-worktree-branch={wt.branch ?? (wt.detached ? 'detached' : '')}>
                            {wt.branch ?? (wt.detached
                              ? t('settings.gitWorktrees.detached')
                              : t('settings.gitWorktrees.noBranch'))}
                          </strong>
                          {wt.isMain ? (
                            <span className="git-wt-badge git-wt-badge--main">
                              {t('settings.gitWorktrees.mainBadge')}
                            </span>
                          ) : null}
                          <span
                            className={`git-wt-badge${wt.dirty ? ' git-wt-badge--warn' : ''}`}
                            data-worktree-dirty={wt.dirty === null ? 'unknown' : wt.dirty ? 'dirty' : 'clean'}
                          >
                            {wt.dirty === null
                              ? t('settings.gitWorktrees.dirtyUnknown')
                              : wt.dirty
                                ? t('settings.gitWorktrees.dirty')
                                : t('settings.gitWorktrees.clean')}
                          </span>
                        </div>
                        <code className="git-wt-path" title={wt.path}>{wt.path}</code>
                      </div>
                      <div className="git-wt-row__actions">
                        {!wt.isMain ? (
                          <>
                            <button
                              type="button"
                              className="button button--ghost button--small"
                              disabled={busyPath === wt.path}
                              onClick={() => void handleRemove(wt, false, group.repoRoot)}
                            >
                              <Trash2 size={12} aria-hidden="true" />
                              <span>{t('common.action.remove')}</span>
                            </button>
                            <button
                              type="button"
                              className="button button--ghost button--small git-wt-force"
                              disabled={busyPath === wt.path}
                              onClick={() => void handleRemove(wt, true, group.repoRoot)}
                            >
                              <span>{t('settings.gitWorktrees.forceRemove')}</span>
                            </button>
                          </>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="git-wt-list">
            {worktrees.map((wt) => (
              <div key={wt.path} className="git-wt-row" data-worktree-path={wt.path}>
                <div className="git-wt-row__main">
                  <div className="git-wt-row__top">
                    <strong data-worktree-branch={wt.branch ?? (wt.detached ? 'detached' : '')}>
                      {wt.branch ?? (wt.detached
                        ? t('settings.gitWorktrees.detached')
                        : t('settings.gitWorktrees.noBranch'))}
                    </strong>
                    {wt.isMain ? (
                      <span className="git-wt-badge git-wt-badge--main">
                        {t('settings.gitWorktrees.mainBadge')}
                      </span>
                    ) : null}
                    {wt.locked ? (
                      <span className="git-wt-badge">
                        <Lock size={11} aria-hidden="true" />
                        <span>{t('settings.gitWorktrees.lockedBadge')}</span>
                      </span>
                    ) : null}
                    {wt.prunable ? (
                      <span className="git-wt-badge git-wt-badge--warn">
                        {t('settings.gitWorktrees.prunableBadge')}
                      </span>
                    ) : null}
                    <span
                      className={`git-wt-badge${wt.dirty ? ' git-wt-badge--warn' : ''}`}
                      data-worktree-dirty={wt.dirty === null ? 'unknown' : wt.dirty ? 'dirty' : 'clean'}
                    >
                      {wt.dirty === null
                        ? t('settings.gitWorktrees.dirtyUnknown')
                        : wt.dirty
                          ? t('settings.gitWorktrees.dirty')
                          : t('settings.gitWorktrees.clean')}
                    </span>
                    {wt.head ? <code className="git-wt-head">{wt.head.slice(0, 8)}</code> : null}
                  </div>
                  <code className="git-wt-path" title={wt.path}>{wt.path}</code>
                </div>
                <div className="git-wt-row__actions">
                  {!wt.isMain ? (
                    <>
                      <button
                        type="button"
                        className="button button--ghost button--small"
                        disabled={busyPath === wt.path}
                        onClick={() => void handleRemove(wt, false)}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        <span>{t('common.action.remove')}</span>
                      </button>
                      <button
                        type="button"
                        className="button button--ghost button--small git-wt-force"
                        disabled={busyPath === wt.path}
                        onClick={() => void handleRemove(wt, true)}
                      >
                        <span>{t('settings.gitWorktrees.forceRemove')}</span>
                      </button>
                    </>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </>
  );
}
