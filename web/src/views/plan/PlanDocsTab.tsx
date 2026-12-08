import * as React from 'react';
import { useEffect, useState } from 'react';
import { FileText } from 'lucide-react';
import { api, ApiError, type PmDocEntry } from '../../lib/api';
import { Markdown } from '../../lib/markdown';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';

export interface PlanDocsTabProps {
  projectId: string;
  docs: readonly PmDocEntry[];
  initialSelectedDoc?: { path: string; content: string; updatedAt: number } | null;
}

export function PlanDocsTab({
  projectId,
  docs,
  initialSelectedDoc = null,
}: PlanDocsTabProps) {
  const { t } = useT();
  const [activePath, setActivePath] = useState<string>(
    initialSelectedDoc?.path ?? docs[0]?.path ?? '',
  );
  const [content, setContent] = useState<string>(initialSelectedDoc?.content ?? '');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!activePath && docs[0]?.path) {
      setActivePath(docs[0].path);
    }
  }, [activePath, docs]);

  useEffect(() => {
    if (
      !projectId ||
      !activePath ||
      (initialSelectedDoc && initialSelectedDoc.path === activePath)
    ) {
      return;
    }
    let active = true;
    setLoading(true);
    setError('');
    void api
      .pmDocContent(projectId, activePath)
      .then((res) => {
        if (active) setContent(res.doc.content);
      })
      .catch((cause) => {
        if (active) setError(cause instanceof ApiError ? cause.message : t('pm.error.load'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [activePath, initialSelectedDoc, projectId, t]);

  if (docs.length === 0) {
    return (
      <div className="plan-empty-box" data-testid="plan-docs-tab">
        {t('pm.docs.empty')}
      </div>
    );
  }

  return (
    <div className="plan-docs-split" data-testid="plan-docs-tab">
      <aside className="plan-docs-list" aria-label={t('pm.tabs.docs')}>
        {docs.map((doc) => {
          const isActive = activePath === doc.path;
          return (
            <button
              key={doc.path}
              type="button"
              className={`plan-doc-row${isActive ? ' plan-doc-row--active' : ''}`}
              aria-current={isActive ? 'page' : undefined}
              onClick={() => setActivePath(doc.path)}
            >
              <span className="plan-doc-row__top">
                <FileText size={12} aria-hidden="true" />
                <strong>{doc.title}</strong>
              </span>
              <span className="plan-doc-row__meta">
                <span>{t(`pm.docs.category.${doc.category}`)}</span>
                <code>{doc.path}</code>
              </span>
            </button>
          );
        })}
      </aside>

      <section className="plan-docs-preview">
        {loading ? (
          <div className="plan-loading">
            <Spinner size={16} />
          </div>
        ) : error ? (
          <div className="plan-alert plan-alert--error" role="alert">
            {error}
          </div>
        ) : content ? (
          <Markdown source={content} />
        ) : (
          <div className="plan-empty-box">{t('pm.docs.selectHint')}</div>
        )}
      </section>
    </div>
  );
}
