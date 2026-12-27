import * as React from 'react';
import { useEffect, useState } from 'react';
import { Plus, Pencil, Play, Trash2 } from 'lucide-react';
import type { Host } from '../../lib/api';
import { IconButton } from '../../components/ui';
import { useT } from '../../i18n/store';
import {
  presetStepRounds,
  type DelegationPreset,
} from '../../lib/delegationPresets/model';
import {
  loadDelegationPresetState,
  removeDelegationPresetForUser,
} from '../../lib/delegationPresets/store';
import { DelegationPresetEditor } from './DelegationPresetEditor';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/74-delegation-presets.css');
}

export function DelegationPresetPanel({
  userId,
  hosts,
  onOpenDelegationReview,
}: {
  userId: string | null;
  hosts: Host[];
  onOpenDelegationReview: (delegationId: string | null) => void;
}) {
  const { t } = useT();
  const [presets, setPresets] = useState<DelegationPreset[]>(() =>
    loadDelegationPresetState(userId ?? '').presets,
  );
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState<{
    mode: 'edit' | 'preview';
    preset: DelegationPreset | null;
  } | null>(null);

  useEffect(() => {
    setPresets(loadDelegationPresetState(userId ?? '').presets);
    setError('');
  }, [userId]);

  const remove = (preset: DelegationPreset) => {
    if (!userId) return;
    const result = removeDelegationPresetForUser(userId, preset.id);
    if (!result.ok) {
      setError(t('shell.orchestrate.personalPresets.errorStorage'));
      return;
    }
    setError('');
    setPresets(result.state.presets);
  };

  return (
    <section
      className="canvas-card orchestrate-delegation-presets"
      data-testid="delegation-presets"
    >
      <header className="canvas-card__head orchestrate-delegation-presets__head">
        <div className="canvas-card__title-group">
          <h3 className="canvas-card__title">{t('shell.orchestrate.personalPresets.title')}</h3>
        </div>
        <button
          type="button"
          className="button button--small"
          data-testid="delegation-preset-new"
          disabled={!userId}
          onClick={() => setDialog({ mode: 'edit', preset: null })}
        >
          <Plus size={12} aria-hidden="true" />
          {t('shell.orchestrate.personalPresets.new')}
        </button>
      </header>
      <p className="canvas-note">{t('shell.orchestrate.personalPresets.subtitle')}</p>

      {error ? <div className="field-error" role="alert">{error}</div> : null}
      {presets.length === 0 ? (
        <p className="orchestrate-delegation-presets__empty">
          {t('shell.orchestrate.personalPresets.empty')}
        </p>
      ) : (
        <div className="orchestrate-delegation-presets__list">
          {presets.map((preset) => (
            <div
              className="orchestrate-delegation-presets__row"
              key={preset.id}
              data-preset-row={preset.id}
            >
              <div className="orchestrate-delegation-presets__copy">
                <strong>{preset.title}</strong>
                <span>
                  {t('shell.orchestrate.personalPresets.summary', {
                    steps: preset.steps.length,
                    rounds: presetStepRounds(preset.steps),
                  })}
                </span>
              </div>
              <div className="orchestrate-delegation-presets__actions">
                <button
                  type="button"
                  className="button button--small button--accent"
                  data-preset-reuse={preset.id}
                  onClick={() => setDialog({ mode: 'preview', preset })}
                >
                  <Play size={12} aria-hidden="true" />
                  {t('shell.orchestrate.personalPresets.reuse')}
                </button>
                <IconButton
                  icon={Pencil}
                  label={t('shell.orchestrate.personalPresets.edit')}
                  data-preset-edit={preset.id}
                  onClick={() => setDialog({ mode: 'edit', preset })}
                />
                <IconButton
                  icon={Trash2}
                  label={t('shell.orchestrate.personalPresets.delete')}
                  data-preset-delete={preset.id}
                  onClick={() => remove(preset)}
                />
              </div>
            </div>
          ))}
        </div>
      )}

      {dialog ? (
        <DelegationPresetEditor
          userId={userId}
          hosts={hosts}
          mode={dialog.mode}
          preset={dialog.preset}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setPresets(loadDelegationPresetState(userId ?? '').presets);
            setDialog(null);
          }}
          onCreated={(reviewId) => {
            setDialog(null);
            onOpenDelegationReview(reviewId);
          }}
        />
      ) : null}
    </section>
  );
}
