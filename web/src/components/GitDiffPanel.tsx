import { useCallback, useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  GitBranch,
  GitCommitHorizontal,
  RefreshCw,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  type GitDiffResponse,
  type GitDiffScope,
  type GitStatusResponse,
  type Host,
} from '../lib/api';
import { classifyDiffLine, GitDiffFileCard } from './GitDiffFileCard';
import { EmptyState, IconButton, Spinner } from './ui';
import { useT } from '../i18n/store';

export { classifyDiffLine };

export interface GitDiffPanelProps {
  hostId: string | null;
  cwd: string | null;
  hostKind?: Host['kind'] | null;
  onClose: () => void;
  /** Optional preloaded state for deterministic SSR and unit tests. */
  initialStatus?: GitStatusResponse | null;
  initialDiff?: GitDiffResponse | null;
}

type FeedbackState = { kind: 'ok' | 'error'; text: string } | null;

const DIFF_SCOPES: ReadonlyArray<GitDiffScope> = ['unstaged', 'staged', 'branch'];

function errorMessageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function GitDiffPanel({
  hostId,
  cwd,
  hostKind = 'local',
  onClose,
  initialStatus = null,
  initialDiff = null,
}: GitDiffPanelProps) {
  const { t } = useT();
  const [scope, setScope] = useState<GitDiffScope>(initialDiff?.scope ?? 'unstaged');
  const [status, setStatus] = useState<GitStatusResponse | null>(initialStatus);
  const [diff, setDiff] = useState<GitDiffResponse | null>(initialDiff);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [expandedFiles, setExpandedFiles] = useState<Set<string>>(() => {
    const first = initialDiff?.files?.[0]?.path;
    return first ? new Set([first]) : new Set();
  });
  const [commitMessage, setCommitMessage] = useState('');
  const [commitExpanded, setCommitExpanded] = useState(true);
  const [stageAll, setStageAll] = useState(true);
  const [suggesting, setSuggesting] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackState>(null);

  const isLocalHost = !hostKind || hostKind === 'local';
  const canInspect = Boolean(hostId && cwd && isLocalHost);

  const fetchStatus = useCallback(async () => {
    if (!hostId || !cwd || !isLocalHost) return null;
    setLoadingStatus(true);
    setLoadError('');
    try {
      const next = await api.gitStatus(hostId, cwd);
      setStatus(next);
      if (next.staged.length > 0 && next.unstaged.length === 0 && next.untracked.length === 0) {
        setStageAll(false);
      }
      return next;
    } catch (cause) {
      setLoadError(errorMessageOf(cause, t('git.panel.loadError')));
      return null;
    } finally {
      setLoadingStatus(false);
    }
  }, [hostId, cwd, isLocalHost, t]);

  const fetchDiff = useCallback(
    async (targetScope: GitDiffScope) => {
      if (!hostId || !cwd || !isLocalHost) return;
      setLoadingDiff(true);
      try {
        const next = await api.gitDiff(hostId, cwd, targetScope);
        setDiff(next);
        setExpandedFiles((current) => {
          const valid = new Set(next.files.map((item) => item.path));
          const preserved = new Set([...current].filter((item) => valid.has(item)));
          if (preserved.size === 0 && next.files[0]) preserved.add(next.files[0].path);
          return preserved;
        });
      } catch (cause) {
        setLoadError(errorMessageOf(cause, t('git.panel.diffError')));
      } finally {
        setLoadingDiff(false);
      }
    },
    [hostId, cwd, isLocalHost, t],
  );

  const refreshAll = useCallback(async () => {
    if (!canInspect) return;
    setFeedback(null);
    const nextStatus = await fetchStatus();
    if (nextStatus?.isGitRepo) await fetchDiff(scope);
    else if (nextStatus) setDiff(null);
  }, [canInspect, fetchDiff, fetchStatus, scope]);

  useEffect(() => {
    if (initialStatus || initialDiff) return;
    if (!canInspect) {
      setStatus(null);
      setDiff(null);
      setLoadError('');
      return;
    }
    let active = true;
    void fetchStatus().then((nextStatus) => {
      if (active && nextStatus?.isGitRepo) void fetchDiff(scope);
    });
    return () => {
      active = false;
    };
  }, [canInspect, hostId, cwd]);

  const handleScopeChange = (nextScope: GitDiffScope) => {
    setScope(nextScope);
    if (canInspect && status?.isGitRepo) void fetchDiff(nextScope);
  };

  const toggleFile = (filePath: string) => {
    setExpandedFiles((current) => {
      const next = new Set(current);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  };

  const handleSuggestMessage = async () => {
    if (!hostId || !cwd || suggesting) return;
    setSuggesting(true);
    setFeedback(null);
    try {
      const result = await api.gitSuggestCommitMessage(hostId, cwd);
      setCommitMessage(result.message);
    } catch (cause) {
      setFeedback({ kind: 'error', text: errorMessageOf(cause, t('git.commit.suggestError')) });
    } finally {
      setSuggesting(false);
    }
  };

  const handleCommit = async () => {
    if (!hostId || !cwd || committing) return;
    const trimmed = commitMessage.trim();
    if (!trimmed) {
      setFeedback({ kind: 'error', text: t('git.commit.emptyMessage') });
      return;
    }
    setCommitting(true);
    setFeedback(null);
    try {
      const result = await api.gitCommit(hostId, { cwd, message: trimmed, stageAll });
      setCommitMessage('');
      setFeedback({
        kind: 'ok',
        text: t('git.commit.success', { sha: result.shortSha, summary: result.summary }),
      });
      const nextStatus = await fetchStatus();
      if (nextStatus?.isGitRepo) await fetchDiff(scope);
    } catch (cause) {
      setFeedback({ kind: 'error', text: errorMessageOf(cause, t('git.commit.error')) });
    } finally {
      setCommitting(false);
    }
  };

  const handlePush = async () => {
    if (!hostId || !cwd || pushing) return;
    setPushing(true);
    setFeedback(null);
    try {
      const result = await api.gitPush(hostId, cwd);
      setFeedback({
        kind: 'ok',
        text: t('git.push.success', { branch: result.branch, remote: result.remote }),
      });
      await fetchStatus();
    } catch (cause) {
      setFeedback({ kind: 'error', text: errorMessageOf(cause, t('git.push.error')) });
    } finally {
      setPushing(false);
    }
  };

  const unstagedCount = (status?.unstaged.length ?? 0) + (status?.untracked.length ?? 0);
  const stagedCount = status?.staged.length ?? 0;
  const scopeCounts: Record<GitDiffScope, number | null> = {
    unstaged: status?.isGitRepo ? unstagedCount : null,
    staged: status?.isGitRepo ? stagedCount : null,
    branch: diff?.scope === 'branch' ? diff.files.length : null,
  };
  const scopeLabel = (entry: GitDiffScope) =>
    entry === 'unstaged'
      ? t('git.scope.unstaged')
      : entry === 'staged'
        ? t('git.scope.staged')
        : t('git.scope.branch');

  const files = Array.isArray(diff?.files) ? diff.files : [];

  return (
    <aside
      className="artifact-panel git-panel"
      aria-label={t('git.panel.title')}
      data-testid="git-diff-panel"
    >
      <header className="artifact-head">
        <div className="artifact-title">
          <GitBranch size={13} aria-hidden="true" />
          <span>{t('git.panel.title')}</span>
          {status?.isGitRepo && status.totalChanged > 0 ? (
            <span className="artifact-count">{status.totalChanged}</span>
          ) : null}
        </div>
        <div className="git-panel__head-actions">
          {canInspect ? (
            <IconButton
              icon={RefreshCw}
              label={t('git.panel.refresh')}
              disabled={loadingStatus || loadingDiff}
              onClick={() => void refreshAll()}
            />
          ) : null}
          <IconButton icon={X} label={t('git.panel.close')} onClick={onClose} />
        </div>
      </header>

      {!cwd || !hostId ? (
        <div className="git-panel__empty">
          <EmptyState>{t('git.panel.noWorkspace')}</EmptyState>
        </div>
      ) : !isLocalHost ? (
        <div className="git-panel__empty">
          <EmptyState>{t('git.panel.localOnly')}</EmptyState>
        </div>
      ) : loadingStatus && !status ? (
        <div className="git-panel__loading">
          <Spinner size={14} />
          <span>{t('git.panel.loading')}</span>
        </div>
      ) : loadError && !status ? (
        <div className="git-panel__banner git-panel__banner--error" role="alert">
          {loadError}
        </div>
      ) : status && !status.isGitRepo ? (
        <div className="git-panel__empty">
          <EmptyState>{t('git.panel.notGitRepo')}</EmptyState>
        </div>
      ) : (
        <>
          <div className="git-panel__summary" data-testid="git-status-bar">
            <div className="git-panel__branch-row">
              <span className="git-panel__branch" title={status?.branch ?? ''}>
                <GitBranch size={12} aria-hidden="true" />
                <span>
                  {status?.branch && status.branch !== '(detached)'
                    ? status.branch
                    : t('git.panel.branchDetached')}
                </span>
              </span>
              <span className="git-panel__sync">
                {status && status.ahead > 0 ? (
                  <span className="git-pill git-pill--ahead" title={t('git.panel.ahead', { count: status.ahead })}>
                    <ArrowUp size={10} aria-hidden="true" />
                    {status.ahead}
                  </span>
                ) : null}
                {status && status.behind > 0 ? (
                  <span className="git-pill git-pill--behind" title={t('git.panel.behind', { count: status.behind })}>
                    <ArrowDown size={10} aria-hidden="true" />
                    {status.behind}
                  </span>
                ) : null}
              </span>
            </div>
            <div className="git-panel__counts">
              {status && status.totalChanged > 0 ? (
                <span>{t('git.panel.changedCount', { count: status.totalChanged })}</span>
              ) : (
                <span className="git-panel__clean">
                  <Check size={11} aria-hidden="true" />
                  {t('git.panel.clean')}
                </span>
              )}
              {diff && files.length > 0 ? (
                <span className="git-panel__totals">
                  {t('git.diff.filesSummary', {
                    files: files.length,
                    additions: diff.totalAdditions,
                    deletions: diff.totalDeletions,
                  })}
                </span>
              ) : null}
            </div>
          </div>

          <div className="git-panel__tabs" role="tablist" aria-label={t('git.scope.label')}>
            {DIFF_SCOPES.map((entry) => {
              const active = scope === entry;
              const count = scopeCounts[entry];
              return (
                <button
                  key={entry}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-git-scope={entry}
                  className={`git-panel__tab${active ? ' is-active' : ''}`}
                  onClick={() => handleScopeChange(entry)}
                >
                  <span>{scopeLabel(entry)}</span>
                  {count !== null && count > 0 ? (
                    <span className="git-panel__tab-badge">{count}</span>
                  ) : null}
                </button>
              );
            })}
          </div>

          <div className="artifact-scroll git-panel__scroll">
            {loadError ? (
              <div className="git-panel__banner git-panel__banner--error" role="alert">
                {loadError}
              </div>
            ) : null}
            {diff?.scope === 'branch' && diff.baseRef ? (
              <div className="git-panel__base-ref">
                {t('git.diff.baseRef', { ref: diff.baseRef })}
              </div>
            ) : null}
            {diff?.truncated ? (
              <div className="git-panel__banner git-panel__banner--warn" role="status">
                {t('git.diff.truncated')}
              </div>
            ) : null}
            {loadingDiff ? (
              <div className="git-panel__loading">
                <Spinner size={13} />
                <span>{t('git.panel.loadingDiff')}</span>
              </div>
            ) : files.length === 0 ? (
              <div className="git-panel__empty-diff">{t('git.diff.empty')}</div>
            ) : (
              <div className="git-diff-list">
                {files.map((file) => (
                  <GitDiffFileCard
                    key={`${scope}:${file.path}`}
                    file={file}
                    expanded={expandedFiles.has(file.path)}
                    onToggle={() => toggleFile(file.path)}
                  />
                ))}
              </div>
            )}
          </div>

          <section className="git-panel__commit" aria-label={t('git.commit.sectionTitle')}>
            <div className="git-panel__commit-head">
              <button type="button" className="git-panel__commit-title" aria-expanded={commitExpanded}
                onClick={() => setCommitExpanded((value) => !value)}>
                {commitExpanded ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                {t('git.commit.sectionTitle')}
              </button>
              <button
                type="button"
                className="git-panel__suggest-btn"
                data-git-action="suggest"
                disabled={suggesting || committing || pushing}
                onClick={() => { setCommitExpanded(true); void handleSuggestMessage(); }}
              >
                {suggesting ? <Spinner size={11} /> : <Sparkles size={11} aria-hidden="true" />}
                <span>{suggesting ? t('git.commit.suggesting') : t('git.commit.suggest')}</span>
              </button>
            </div>

            <div className="git-panel__commit-fields" hidden={!commitExpanded}>
              <textarea
                className="git-panel__commit-input"
                rows={2}
                value={commitMessage}
                disabled={committing || pushing}
                placeholder={t('git.commit.placeholder')}
                aria-label={t('git.commit.messageLabel')}
                onChange={(event) => setCommitMessage(event.target.value)}
              />
              <label className="git-panel__stage-toggle">
                <input
                  type="checkbox"
                  checked={stageAll}
                  disabled={committing || pushing}
                  onChange={(event) => setStageAll(event.target.checked)}
                />
                <span>{t('git.commit.stageAll')}</span>
              </label>
              <div className="git-panel__commit-actions">
                <button
                  type="button"
                  className="button button--small button--accent git-panel__action-btn"
                  data-git-action="commit"
                  disabled={committing || pushing || !commitMessage.trim()}
                  onClick={() => void handleCommit()}
                >
                  {committing ? <Spinner size={12} /> : <GitCommitHorizontal size={12} aria-hidden="true" />}
                  <span>{committing ? t('git.commit.committing') : t('git.commit.submit')}</span>
                </button>
                <button
                  type="button"
                  className="button button--small git-panel__action-btn"
                  data-git-action="push"
                  disabled={committing || pushing}
                  onClick={() => void handlePush()}
                >
                  {pushing ? <Spinner size={12} /> : <Upload size={12} aria-hidden="true" />}
                  <span>{pushing ? t('git.push.pushing') : t('git.push.submit')}</span>
                </button>
              </div>
            </div>

            {feedback ? (
              <div
                className={`git-panel__banner ${
                  feedback.kind === 'ok' ? 'git-panel__banner--ok' : 'git-panel__banner--error'
                }`}
                role={feedback.kind === 'error' ? 'alert' : 'status'}
              >
                {feedback.text}
              </div>
            ) : null}
          </section>
        </>
      )}
    </aside>
  );
}
