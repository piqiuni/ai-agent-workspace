import * as React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { Check, Copy, Sparkles, Wand2, X } from 'lucide-react';
import {
  api,
  ApiError,
  type DodItem,
  type WorkItem,
  type WorkItemPriority,
  type WorkItemType,
} from '../../lib/api';
import { desktopBridge } from '../../lib/desktop';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';
import { parseIssueDraftBlocks, parsePlainTextIssueDraft } from './issueDraftParser';

export interface IssueIntakeModalProps {
  projectId: string;
  projectName?: string;
  initialNotes?: string;
  initialDraftText?: string;
  phases?: readonly string[];
  onClose: () => void;
  onCreated: (item: WorkItem) => void;
}

const TYPES: readonly WorkItemType[] = ['feature', 'bug', 'epic', 'chore', 'doc'];
const PRIORITIES: readonly WorkItemPriority[] = ['p0', 'p1', 'p2', 'p3'];

function errMsg(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function formatDodLines(dod: readonly DodItem[]): string {
  return dod
    .map((entry) => (entry.checked ? `[x] ${entry.text}` : entry.text))
    .join('\n');
}

function parseDodLines(raw: string): DodItem[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const checked = /^\[x\]/i.test(line);
      const text = line.replace(/^\[([ xX])\]\s*/, '').trim();
      return { text, checked };
    })
    .filter((entry) => entry.text.length > 0);
}

export function IssueIntakeModal({
  projectId,
  projectName,
  initialNotes = '',
  initialDraftText = '',
  phases = [],
  onClose,
  onCreated,
}: IssueIntakeModalProps) {
  const { t } = useT();
  const seeded = useMemo(
    () => (initialDraftText.trim() ? parsePlainTextIssueDraft(initialDraftText) : null),
    [initialDraftText],
  );

  const [notes, setNotes] = useState(initialNotes);
  const [intakePrompt, setIntakePrompt] = useState('');
  const [intakeBindingId, setIntakeBindingId] = useState<string | undefined>(undefined);
  const [rawReply, setRawReply] = useState(initialDraftText);

  const [title, setTitle] = useState(seeded?.title ?? '');
  const [type, setType] = useState<WorkItemType>(seeded?.type ?? 'feature');
  const [phase, setPhase] = useState(seeded?.phase ?? '');
  const [priority, setPriority] = useState<WorkItemPriority>(seeded?.priority ?? 'p1');
  const [ownerFilesRaw, setOwnerFilesRaw] = useState(seeded?.ownerFiles.join(', ') ?? '');
  const [dodRaw, setDodRaw] = useState(seeded ? formatDodLines(seeded.dod) : '');
  const [body, setBody] = useState(seeded?.body ?? '');

  const [preparing, setPreparing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const ownerFiles = useMemo(
    () =>
      ownerFilesRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    [ownerFilesRaw],
  );
  const dod = useMemo(() => parseDodLines(dodRaw), [dodRaw]);

  const handlePrepareIntake = async () => {
    setPreparing(true);
    setError('');
    setNotice('');
    try {
      const res = await api.pmPrepareIntake(projectId, {
        initialNotes: notes.trim() || undefined,
      });
      setIntakePrompt(res.intakePrompt);
      setIntakeBindingId(res.binding.id);
    } catch (cause) {
      setError(errMsg(cause, t('pm.error.save')));
    } finally {
      setPreparing(false);
    }
  };

  const handleCopyPrompt = async () => {
    if (!intakePrompt) return;
    await desktopBridge.copyText(intakePrompt);
    setCopied(true);
    setNotice(t('pm.intake.copiedPrompt'));
  };

  const handleParseReply = () => {
    setError('');
    setNotice('');
    const blocks = parseIssueDraftBlocks(rawReply);
    const parsed = blocks[0] ?? parsePlainTextIssueDraft(rawReply);
    if (!parsed) {
      setError(t('pm.intake.parseEmpty'));
      return;
    }
    setTitle(parsed.title);
    if (parsed.type) setType(parsed.type);
    if (parsed.phase !== undefined) setPhase(parsed.phase ?? '');
    if (parsed.priority) setPriority(parsed.priority);
    if (parsed.ownerFiles.length > 0) setOwnerFilesRaw(parsed.ownerFiles.join(', '));
    if (parsed.dod.length > 0) setDodRaw(formatDodLines(parsed.dod));
    if (parsed.body) setBody(parsed.body);
    setNotice(t('pm.intake.parseFound', { title: parsed.title }));
  };

  const handleConfirmCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      const res = await api.createPmItem(projectId, {
        title: cleanTitle,
        type,
        phase: phase.trim() || null,
        priority,
        ownerFiles,
        dod,
        body: body.trim() || undefined,
        intakeBindingId,
      });
      onCreated(res.item);
    } catch (cause) {
      setError(errMsg(cause, t('pm.error.save')));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="plan-modal-backdrop"
      data-testid="issue-intake-modal-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="plan-modal plan-modal--wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="issue-intake-modal-title"
        data-testid="issue-intake-modal"
      >
        <header className="plan-modal__head">
          <div className="plan-modal__title-wrap">
            <Sparkles size={16} aria-hidden="true" />
            <div>
              <h2 id="issue-intake-modal-title">
                {projectName ? `${t('pm.intake.title')} · ${projectName}` : t('pm.intake.title')}
              </h2>
              <p className="plan-modal__sub">{t('pm.intake.subtitle')}</p>
            </div>
          </div>
          <button
            type="button"
            className="button button--small button--ghost"
            aria-label={t('pm.detail.close')}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </header>

        <form className="plan-modal__body" onSubmit={(e) => void handleConfirmCreate(e)}>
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

          <section className="plan-intake-section">
            <label className="plan-field">
              <span>{t('pm.intake.notesLabel')}</span>
              <textarea
                rows={2}
                placeholder={t('pm.intake.notesPlaceholder')}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </label>
            <div className="plan-modal__inline-actions">
              <button
                type="button"
                className="button button--small button--ghost"
                disabled={preparing}
                onClick={() => void handlePrepareIntake()}
                data-testid="intake-prepare-btn"
              >
                {preparing ? <Spinner size={12} /> : <Sparkles size={12} aria-hidden="true" />}
                <span>{t('pm.intake.prepareBtn')}</span>
              </button>
              {intakePrompt ? (
                <button
                  type="button"
                  className="button button--small button--ghost"
                  onClick={() => void handleCopyPrompt()}
                  data-testid="intake-copy-prompt-btn"
                >
                  {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  <span>{t('pm.intake.copyPrompt')}</span>
                </button>
              ) : null}
            </div>

            {intakePrompt ? (
              <div className="plan-preview-box" data-testid="intake-prompt-preview">
                <div className="plan-preview-box__label">{t('pm.intake.promptReady')}</div>
                <pre className="plan-preview-box__pre">{intakePrompt}</pre>
              </div>
            ) : null}

            <label className="plan-field">
              <span>{t('pm.intake.pasteDraftLabel')}</span>
              <textarea
                rows={3}
                placeholder={t('pm.intake.pasteDraftPlaceholder')}
                value={rawReply}
                onChange={(e) => setRawReply(e.target.value)}
                data-testid="intake-draft-input"
              />
            </label>
            <div className="plan-modal__inline-actions">
              <button
                type="button"
                className="button button--small button--ghost"
                disabled={!rawReply.trim()}
                onClick={handleParseReply}
                data-testid="intake-parse-btn"
              >
                <Wand2 size={12} aria-hidden="true" />
                <span>{t('pm.intake.parseBtn')}</span>
              </button>
            </div>
          </section>

          <div className="plan-create-grid">
            <label className="plan-field plan-field--wide">
              <span>{t('pm.board.createTitle')}</span>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                data-testid="intake-title-input"
              />
            </label>

            <label className="plan-field">
              <span>{t('pm.board.type')}</span>
              <select value={type} onChange={(e) => setType(e.target.value as WorkItemType)}>
                {TYPES.map((entry) => (
                  <option key={entry} value={entry}>
                    {t(`pm.type.${entry}`)}
                  </option>
                ))}
              </select>
            </label>

            <label className="plan-field">
              <span>{t('pm.board.createPhase')}</span>
              <input
                type="text"
                list="plan-intake-phase-options"
                value={phase}
                onChange={(e) => setPhase(e.target.value)}
              />
              {phases.length > 0 ? (
                <datalist id="plan-intake-phase-options">
                  {phases.map((entry) => (
                    <option key={entry} value={entry} />
                  ))}
                </datalist>
              ) : null}
            </label>

            <label className="plan-field">
              <span>{t('pm.board.priority')}</span>
              <select
                value={priority}
                onChange={(e) => setPriority(e.target.value as WorkItemPriority)}
              >
                {PRIORITIES.map((entry) => (
                  <option key={entry} value={entry}>
                    {entry.toUpperCase()}
                  </option>
                ))}
              </select>
            </label>

            <label className="plan-field plan-field--wide">
              <span>{t('pm.board.createOwnerFiles')}</span>
              <input
                type="text"
                placeholder={t('pm.board.ownerFilesPlaceholder')}
                value={ownerFilesRaw}
                onChange={(e) => setOwnerFilesRaw(e.target.value)}
              />
            </label>

            <label className="plan-field plan-field--wide">
              <span>{t('pm.board.createDod')}</span>
              <textarea
                rows={3}
                value={dodRaw}
                onChange={(e) => setDodRaw(e.target.value)}
              />
            </label>

            <label className="plan-field plan-field--wide">
              <span>{t('pm.intake.bodyLabel')}</span>
              <textarea
                rows={3}
                placeholder={t('pm.intake.bodyPlaceholder')}
                value={body}
                onChange={(e) => setBody(e.target.value)}
              />
            </label>
          </div>

          {title.trim() ? (
            <div className="plan-preview-box" data-testid="intake-confirm-preview">
              <div className="plan-preview-box__label">{t('pm.intake.previewHeading')}</div>
              <p className="plan-preview-box__text">
                {t('pm.intake.previewSummary', {
                  type: t(`pm.type.${type}`),
                  title: title.trim(),
                  phase: phase.trim() || t('pm.intake.unscheduledPhase'),
                  ownerCount: ownerFiles.length,
                  dodCount: dod.length,
                })}
              </p>
            </div>
          ) : null}

          <footer className="plan-modal__footer">
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={onClose}
            >
              {t('pm.intake.cancel')}
            </button>
            <button
              type="submit"
              className="button button--small button--accent"
              disabled={submitting || !title.trim()}
              data-testid="intake-confirm-create-btn"
            >
              {submitting ? <Spinner size={12} /> : null}
              <span>{t('pm.intake.confirmCreate')}</span>
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
}
