import { Sparkles, Workflow } from 'lucide-react';
import type { PluginWorkflowPreset } from '../../lib/api';
import type { ContributedWorkflowPreset } from '../../lib/pluginContributions';
import { useT } from '../../i18n/store';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/35-plugins-collab.css');
}

export interface WorkflowPresetsCardProps {
  presets: readonly ContributedWorkflowPreset[];
  /** Opens the delegation plan form prefilled with this preset. Never auto-dispatches. */
  onApplyPreset: (preset: PluginWorkflowPreset) => void;
}

/**
 * ADR 0027 §2.2 & ADR 0017 / 0019: Displays workflow presets contributed by
 * enabled declarative plugins. Applying a preset only prefills the delegation
 * compose dialog for human review and confirmation.
 */
export function WorkflowPresetsCard({
  presets,
  onApplyPreset,
}: WorkflowPresetsCardProps) {
  const { t } = useT();
  if (presets.length === 0) return null;

  return (
    <section
      className="canvas-card plugin-presets-card"
      aria-label={t('shell.orchestrate.presets.title')}
      data-testid="orchestrate-workflow-presets"
    >
      <header className="canvas-card__head">
        <div className="canvas-card__title-group">
          <Sparkles size={14} aria-hidden="true" />
          <h2 className="canvas-card__title">
            {t('shell.orchestrate.presets.title')}
          </h2>
        </div>
        <span className="canvas-chip canvas-chip--accent">
          {t('shell.orchestrate.presets.count', { count: presets.length })}
        </span>
      </header>

      <p className="canvas-note">{t('shell.orchestrate.presets.note')}</p>

      <div className="plugin-presets-grid">
        {presets.map((preset) => (
          <article
            className="plugin-preset-item"
            key={`${preset.pluginId}:${preset.id}`}
            data-preset-id={preset.id}
          >
            <div className="plugin-preset-item__head">
              <div className="plugin-manifest-card__title-row">
                <Workflow size={13} aria-hidden="true" />
                <span className="plugin-manifest-card__name">
                  {preset.title}
                </span>
                <span className="canvas-chip">
                  {t('shell.plugins.presetRole', { role: preset.role })}
                </span>
              </div>
              <span className="canvas-chip">{preset.pluginName}</span>
            </div>

            {preset.description ? (
              <p className="plugin-manifest-card__desc">{preset.description}</p>
            ) : null}

            {preset.suggestedChecks.length > 0 ? (
              <div className="plugin-manifest-card__caps">
                {preset.suggestedChecks.slice(0, 4).map((check, index) => (
                  <span className="canvas-chip" key={`${preset.id}:chk:${index}`}>
                    {check}
                  </span>
                ))}
              </div>
            ) : null}

            <div className="plugin-manifest-card__foot">
              <button
                type="button"
                className="button button--small button--accent"
                data-apply-preset={preset.id}
                onClick={() => onApplyPreset(preset)}
              >
                {t('shell.orchestrate.presets.apply')}
              </button>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
