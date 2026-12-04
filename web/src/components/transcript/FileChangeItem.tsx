import { ChevronRight, FileDiff } from 'lucide-react';
import type { Item } from '../../lib/api';
import { asRecord, basename, readString } from '../../lib/format';
import { useT } from '../../i18n/store';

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
    output.push({ path, diff: patch });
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

export function FileChangeItem({ item }: { item: Item }) {
  const { t } = useT();
  const files = readFileChanges(item);
  return (
    <div className="item-row item-row--detail file-change">
      <div className="detail-heading">
        <FileDiff size={14} aria-hidden="true" />
        <span className="detail-label">{t('console.item.fileChanges')}</span>
        <span className="detail-count">{t('worker.diffFiles', { count: files.length })}</span>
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
