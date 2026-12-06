import { useState } from 'react';
import { MessageSquare, SquareTerminal } from 'lucide-react';
import type { ClaudeResumeMode } from '../../lib/api';
import { useClaudeResumeMode } from '../../lib/claudeMode';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

export function ClaudeModeSettingsCard({
  modeOverride,
}: {
  modeOverride?: ClaudeResumeMode;
} = {}) {
  const { t } = useT();
  const [mode, setMode] = useClaudeResumeMode(modeOverride);
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');

  const handleSelect = async (next: ClaudeResumeMode) => {
    if (saving || next === mode) return;
    setSaving(true);
    setStatusMessage('');
    try {
      const result = await setMode(next);
      setStatusMessage(
        result.synced
          ? t('settings.claudeMode.saved')
          : t('settings.claudeMode.localFallback'),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="claude-mode-card"
      data-claude-mode-settings="true"
      data-claude-mode-value={mode}
    >
      <div className="claude-mode-card__head">
        <span className="claude-mode-card__title">{t('settings.claudeMode.heading')}</span>
        <span className="claude-mode-card__desc">{t('settings.claudeMode.desc')}</span>
      </div>
      <div
        className="claude-mode-card__options"
        role="radiogroup"
        aria-label={t('settings.claudeMode.heading')}
      >
        <button
          type="button"
          role="radio"
          aria-checked={mode === 'turn-resume'}
          data-claude-mode-option="turn-resume"
          disabled={saving}
          className={`claude-mode-option${mode === 'turn-resume' ? ' is-active' : ''}`}
          onClick={() => void handleSelect('turn-resume')}
        >
          <span className="claude-mode-option__top">
            <MessageSquare size={13} aria-hidden="true" />
            <span className="claude-mode-option__label">
              {t('settings.claudeMode.turnResume')}
            </span>
          </span>
          <span className="claude-mode-option__hint">
            {t('settings.claudeMode.turnResumeHint')}
          </span>
        </button>

        <button
          type="button"
          role="radio"
          aria-checked={mode === 'pty-only'}
          data-claude-mode-option="pty-only"
          disabled={saving}
          className={`claude-mode-option${mode === 'pty-only' ? ' is-active' : ''}`}
          onClick={() => void handleSelect('pty-only')}
        >
          <span className="claude-mode-option__top">
            <SquareTerminal size={13} aria-hidden="true" />
            <span className="claude-mode-option__label">
              {t('settings.claudeMode.ptyOnly')}
            </span>
          </span>
          <span className="claude-mode-option__hint">
            {t('settings.claudeMode.ptyOnlyHint')}
          </span>
        </button>
      </div>
      {statusMessage ? (
        <p className="claude-mode-card__status" role="status">
          {statusMessage}
        </p>
      ) : null}
    </div>
  );
}
