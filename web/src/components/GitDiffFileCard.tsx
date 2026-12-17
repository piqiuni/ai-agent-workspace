import { ChevronDown, ChevronRight } from 'lucide-react';
import type { GitFileDiff } from '../lib/api';
import { useT } from '../i18n/store';

export function classifyDiffLine(
  line: string,
): 'add' | 'del' | 'hunk' | 'meta' | 'ctx' {
  if (line.startsWith('@@')) return 'hunk';
  if (
    line.startsWith('diff --git ') ||
    line.startsWith('index ') ||
    line.startsWith('--- ') ||
    line.startsWith('+++ ') ||
    line.startsWith('new file') ||
    line.startsWith('deleted file') ||
    line.startsWith('rename ')
  ) {
    return 'meta';
  }
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  return 'ctx';
}

function statusBadgeTone(status: string): string {
  if (status === 'A' || status === '?') return 'is-add';
  if (status === 'D') return 'is-del';
  if (status === 'U') return 'is-warn';
  return 'is-mod';
}

export function GitDiffFileCard({
  file,
  expanded,
  onToggle,
}: {
  file: GitFileDiff;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useT();
  const lines = expanded && file.diff ? file.diff.split(/\r?\n/) : [];
  const fileStart = Math.max(file.path.lastIndexOf('/'), file.path.lastIndexOf('\\')) + 1;

  return (
    <div className="git-diff-file" data-git-file={file.path}>
      <button
        type="button"
        className="git-diff-file__head"
        aria-expanded={expanded}
        aria-label={t('git.diff.toggleFile', { path: file.path })}
        onClick={onToggle}
      >
        <span className="git-diff-file__chevron" aria-hidden="true">
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
        <span className={`git-diff-file__badge ${statusBadgeTone(file.status)}`}>
          {file.status}
        </span>
        <span className="git-diff-file__path" title={file.path}>
          <span className="git-diff-file__filename">{file.path.slice(fileStart)}</span>
          {fileStart > 0 ? <span className="git-diff-file__directory">{file.path.slice(0, fileStart)}</span> : null}
        </span>
        <span className="git-diff-file__stats">
          {file.additions > 0 ? (
            <span className="git-stat-add">+{file.additions}</span>
          ) : null}
          {file.deletions > 0 ? (
            <span className="git-stat-del">-{file.deletions}</span>
          ) : null}
        </span>
      </button>

      {expanded ? (
        <div className="git-diff-file__body">
          {file.binary ? (
            <div className="git-diff-file__notice">{t('git.diff.binary')}</div>
          ) : (
            <pre className="git-diff-code">
              <code>
                {lines.map((line, index) => (
                  <span
                    key={`${file.path}:${index}`}
                    className={`git-diff-line git-diff-line--${classifyDiffLine(line)}`}
                  >
                    {line || ' '}
                  </span>
                ))}
              </code>
            </pre>
          )}
          {file.truncated ? (
            <div className="git-diff-file__notice">{t('git.diff.truncated')}</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
