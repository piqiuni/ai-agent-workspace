import * as React from 'react';
import { useState } from 'react';
import { ArrowRightCircle, Copy, Download, Sparkles } from 'lucide-react';
import type { LogicalProject } from '../../lib/api';
import { useT } from '../../i18n/store';
import './registerCatalogs';
import type {
  MeetingActionItem,
  MeetingDetailPublic,
  MeetingPromoteToPlanPayload,
} from '../../lib/api/meetings';

export interface MeetingAnalysisCardProps {
  meeting: MeetingDetailPublic;
  busy: boolean;
  projects?: LogicalProject[];
  initialConfirmActionId?: string | null;
  promotedPayload?: MeetingPromoteToPlanPayload | null;
  onAnalyze: () => void | Promise<void>;
  onExportMarkdown: () => void | Promise<void>;
  onCopyMarkdown: () => void | Promise<void>;
  onPromoteToPlan: (input: {
    actionItemId: string;
    confirmed: true;
    projectId: string | null;
    mode: 'inbox' | 'new';
  }) => void | Promise<void>;
}

function formatMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const s = String(totalSec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

export function MeetingAnalysisCard({
  meeting,
  busy,
  projects = [],
  initialConfirmActionId = null,
  promotedPayload = null,
  onAnalyze,
  onExportMarkdown,
  onCopyMarkdown,
  onPromoteToPlan,
}: MeetingAnalysisCardProps) {
  const { t } = useT();
  const [confirmItem, setConfirmItem] = useState<string | null>(initialConfirmActionId);
  const [targetProjectId, setTargetProjectId] = useState('');
  const [targetMode, setTargetMode] = useState<'inbox' | 'new'>('inbox');

  const analysis = meeting.analysis;
  const activeConfirmAction: MeetingActionItem | null = confirmItem && analysis
    ? analysis.actionItems.find((item) => item.id === confirmItem) ?? null
    : null;

  return (
    <section className="meetings-card" data-meeting-analysis="true">
      <div className="meetings-card-head">
        <div className="meetings-controls-row">
          <Sparkles size={16} aria-hidden="true" />
          <h3 className="meetings-card-title">{t('meetings.analysis.heading')}</h3>
        </div>
        <div className="meetings-controls-row">
          <button
            type="button"
            className="meetings-btn meetings-btn--primary"
            disabled={busy || meeting.segments.length === 0}
            data-meeting-analyze-btn="true"
            onClick={() => {
              void onAnalyze();
            }}
          >
            {analysis
              ? t('meetings.analysis.reanalyzeBtn')
              : t('meetings.analysis.analyzeBtn')}
          </button>
          <button
            type="button"
            className="meetings-btn"
            disabled={busy || (meeting.segments.length === 0 && !analysis)}
            data-meeting-export-md="true"
            onClick={() => {
              void onExportMarkdown();
            }}
          >
            <Download size={14} aria-hidden="true" />
            {t('meetings.analysis.exportMd')}
          </button>
          <button
            type="button"
            className="meetings-btn"
            disabled={busy || (meeting.segments.length === 0 && !analysis)}
            data-meeting-copy-md="true"
            onClick={() => {
              void onCopyMarkdown();
            }}
          >
            <Copy size={14} aria-hidden="true" />
            {t('meetings.analysis.copyMd')}
          </button>
        </div>
      </div>

      {!analysis ? (
        <span className="meetings-muted">{t('meetings.analysis.empty')}</span>
      ) : (
        <>
          <div>
            <strong>{t('meetings.analysis.summaryTitle')}</strong>
            <p>{analysis.summary}</p>
          </div>

          {analysis.topics.length > 0 && (
            <div className="meetings-controls-row">
              <strong>{t('meetings.analysis.topicsTitle')}</strong>
              {analysis.topics.map((topic) => (
                <span key={topic} className="meetings-speaker-badge">
                  {topic}
                </span>
              ))}
            </div>
          )}

          {analysis.speakerStats.length > 0 && (
            <div>
              <strong>{t('meetings.analysis.statsTitle')}</strong>
              {analysis.speakerStats.map((stat) => (
                <div key={stat.speakerId} className="meetings-stat-row">
                  <span>{stat.label}</span>
                  <div className="meetings-progress-track" aria-hidden="true">
                    <div
                      className="meetings-progress-fill"
                      style={{ width: `${Math.min(100, Math.max(2, stat.sharePercent))}%` }}
                    />
                  </div>
                  <span>{`${stat.sharePercent}%`}</span>
                </div>
              ))}
            </div>
          )}

          <div>
            <strong>
              {t('meetings.analysis.decisionsTitle', {
                count: String(analysis.decisions.length),
              })}
            </strong>
            {analysis.decisions.length === 0 ? (
              <p className="meetings-muted">{t('meetings.analysis.decisionsEmpty')}</p>
            ) : (
              <ul className="meetings-analysis-list">
                {analysis.decisions.map((decision) => (
                  <li key={decision.id}>
                    <span className="meetings-muted">{`[${formatMs(decision.timestampMs)}] `}</span>
                    <span>{decision.text}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <strong>
              {t('meetings.analysis.actionsTitle', {
                count: String(analysis.actionItems.length),
              })}
            </strong>
            {analysis.actionItems.length === 0 ? (
              <p className="meetings-muted">{t('meetings.analysis.actionsEmpty')}</p>
            ) : (
              <div className="meetings-list">
                {analysis.actionItems.map((item) => (
                  <div
                    key={item.id}
                    className="meetings-action-item"
                    data-meeting-action-item={item.id}
                  >
                    <div className="meetings-card-head">
                      <strong>{item.title}</strong>
                      <div className="meetings-controls-row">
                        <span className="meetings-muted">{`[${formatMs(item.timestampMs)}]`}</span>
                        {item.ownerLabel && (
                          <span className="meetings-speaker-badge">{item.ownerLabel}</span>
                        )}
                        <span className="meetings-muted">
                          {t(`meetings.analysis.priority.${item.priority}`)}
                        </span>
                        <button
                          type="button"
                          className="meetings-btn"
                          disabled={busy}
                          data-meeting-promote-btn={item.id}
                          onClick={() => setConfirmItem(item.id)}
                        >
                          <ArrowRightCircle size={14} aria-hidden="true" />
                          {t('meetings.analysis.promoteBtn')}
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      {activeConfirmAction && (
        <div
          className="meetings-confirm-box"
          role="dialog"
          aria-label={t('meetings.analysis.promoteConfirmTitle')}
          data-meeting-promote-dialog="true"
        >
          <strong>{t('meetings.analysis.promoteConfirmTitle')}</strong>
          <span>{t('meetings.analysis.promoteConfirmDesc')}</span>
          <span>{activeConfirmAction.title}</span>
          <div className="meetings-settings-grid">
            <label className="meetings-field">
              <span>{t('meetings.analysis.promoteProjectLabel')}</span>
              <select
                className="meetings-input"
                value={targetProjectId}
                onChange={(event) => setTargetProjectId(event.target.value)}
              >
                <option value="">{t('meetings.analysis.promoteProjectNone')}</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="meetings-field">
              <span>{t('meetings.analysis.promoteModeLabel')}</span>
              <select
                className="meetings-input"
                value={targetMode}
                onChange={(event) =>
                  setTargetMode(event.target.value === 'new' ? 'new' : 'inbox')
                }
              >
                <option value="inbox">{t('meetings.analysis.promoteModeInbox')}</option>
                <option value="new">{t('meetings.analysis.promoteModeNew')}</option>
              </select>
            </label>
          </div>
          <div className="meetings-controls-row">
            <button
              type="button"
              className="meetings-btn meetings-btn--primary"
              disabled={busy}
              data-meeting-promote-confirm="true"
              onClick={() => {
                const actionItemId = activeConfirmAction.id;
                setConfirmItem(null);
                void onPromoteToPlan({
                  actionItemId,
                  confirmed: true,
                  projectId: targetProjectId || null,
                  mode: targetMode,
                });
              }}
            >
              {t('meetings.analysis.promoteConfirmBtn')}
            </button>
            <button
              type="button"
              className="meetings-btn"
              onClick={() => setConfirmItem(null)}
            >
              {t('meetings.analysis.promoteCancelBtn')}
            </button>
          </div>
        </div>
      )}

      {promotedPayload && (
        <div data-meeting-promoted-payload="true">
          <span className="meetings-muted">{t('meetings.analysis.promotedPayloadLabel')}</span>
          <pre className="meetings-pre">{JSON.stringify(promotedPayload, null, 2)}</pre>
        </div>
      )}
    </section>
  );
}
