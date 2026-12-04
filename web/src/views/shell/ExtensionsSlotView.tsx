import { Puzzle, ShieldCheck } from 'lucide-react';
import { useT } from '../../i18n/store';
import type { ActivityId, ActivityRegistration } from './activityRegistry';

export interface ExtensionsSlotViewProps {
  activities: readonly ActivityRegistration[];
  onSelectActivity: (id: ActivityId) => void;
}

/**
 * Restrained declarative placeholder for domain ④ (Extensions). Lists items
 * currently registered in ActivityRegistry and documents ADR 0023 / ADR 0017
 * boundaries without fabricating unimplemented plugin runtime features.
 */
export function ExtensionsSlotView({
  activities,
  onSelectActivity,
}: ExtensionsSlotViewProps) {
  const { t } = useT();
  const customActivities = activities.filter((item) => !item.builtIn);

  return (
    <div className="activity-canvas-grid activity-canvas-grid--two">
      <section className="canvas-card" aria-label={t('shell.extensions.registeredTitle')}>
        <header className="canvas-card__head">
          <div className="canvas-card__title-group">
            <Puzzle size={14} aria-hidden="true" />
            <h2 className="canvas-card__title">
              {t('shell.extensions.registeredTitle')}
            </h2>
          </div>
          <span className="canvas-chip">
            {t('shell.extensions.registeredCount', { count: activities.length })}
          </span>
        </header>

        <div className="canvas-list">
          {activities.map((item) => {
            const Glyph = item.icon;
            const title = item.labelKey
              ? t(item.labelKey)
              : item.label ?? String(item.id);
            const description = item.descriptionKey
              ? t(item.descriptionKey)
              : item.description ?? '';
            return (
              <div className="canvas-row" key={item.id}>
                <span className="canvas-row__icon" aria-hidden="true">
                  <Glyph size={15} />
                </span>
                <div className="canvas-row__main">
                  <div className="canvas-row__head">
                    <span className="canvas-row__title">{title}</span>
                    <code className="canvas-code">{item.id}</code>
                    <span
                      className={`canvas-chip${item.builtIn ? '' : ' canvas-chip--accent'}`}
                    >
                      {item.builtIn
                        ? t('shell.extensions.kindBuiltIn')
                        : t('shell.extensions.kindCustom')}
                    </span>
                    {item.keepAlive ? (
                      <span className="canvas-chip canvas-chip--ok">
                        {t('shell.extensions.keepAlive')}
                      </span>
                    ) : null}
                  </div>
                  {description ? (
                    <p className="canvas-row__meta">{description}</p>
                  ) : null}
                </div>
                <span className="canvas-row__aside">
                  {t('shell.extensions.order', { order: item.order })}
                </span>
                {item.id !== 'extensions' ? (
                  <button
                    type="button"
                    className="button button--small button--ghost"
                    onClick={() => onSelectActivity(item.id)}
                  >
                    {t('common.action.open')}
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>

        {customActivities.length === 0 ? (
          <p className="canvas-note">{t('shell.extensions.customEmpty')}</p>
        ) : null}
      </section>

      <section className="canvas-card" aria-label={t('shell.extensions.roadmapTitle')}>
        <header className="canvas-card__head">
          <div className="canvas-card__title-group">
            <ShieldCheck size={14} aria-hidden="true" />
            <h2 className="canvas-card__title">
              {t('shell.extensions.roadmapTitle')}
            </h2>
          </div>
        </header>

        <p className="canvas-copy">{t('shell.extensions.roadmapBody')}</p>

        <ul className="canvas-bullets">
          <li>{t('shell.extensions.boundaryRegistry')}</li>
          <li>{t('shell.extensions.boundaryCli')}</li>
          <li>{t('shell.extensions.boundaryReview')}</li>
        </ul>
      </section>
    </div>
  );
}
