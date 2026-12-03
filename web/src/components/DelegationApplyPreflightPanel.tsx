import type { DelegationApplyPreflight } from '../lib/api';
import type { Translator } from '../i18n/store';
import { Spinner } from './ui';

/**
 * Read-only human-confirmation preflight. This panel never offers a merge,
 * apply, checkout, or execution action (ADR 0019, ADR 0022).
 */
export function DelegationApplyPreflightPanel({
  preflight,
  loading,
  error,
  t,
}: {
  preflight: DelegationApplyPreflight | null;
  loading: boolean;
  error: string;
  t: Translator['t'];
}) {
  return (
    <section
      className="delegation-review-section delegation-apply-preflight"
      data-execution-authority="none"
    >
      <h3 className="delegation-review-title">{t('dialog.review.applyPreflight')}</h3>
      {loading ? (
        <div className="settings-loading">
          <Spinner size={12} />
          {t('dialog.review.loading.preflight')}
        </div>
      ) : error ? (
        <div className="field-error">{error}</div>
      ) : preflight ? (
        <>
          <div className="delegation-review-grid">
            <PreflightField label={t('dialog.review.field.state')} value={preflight.state} />
            <PreflightField
              label={t('dialog.review.field.applyMode')}
              value={preflight.applyMode}
            />
            <PreflightField
              label={t('dialog.review.field.humanConfirmation')}
              value={String(preflight.requiresHumanConfirmation)}
            />
            <PreflightField
              label={t('dialog.review.field.executionAuthority')}
              value={preflight.executionAuthority}
            />
          </div>
          <div className="delegation-review-files">
            <span className="delegation-review-caption">
              {preflight.checks.length} checks
            </span>
            <ul className="delegation-review-file-list">
              {preflight.checks.map((check) => (
                <li key={check.id} className="delegation-review-check">
                  <span className={`chip chip--${preflightCheckTone(check.state)}`}>
                    {check.state}
                  </span>
                  <span>{check.id}</span>
                  {check.detail ? (
                    <span className="muted">{check.detail}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
          {preflight.blockers.length > 0 ? (
            <div className="delegation-review-caption">
              {t('dialog.review.field.blockers')}: {preflight.blockers.join(', ')}
            </div>
          ) : null}
          <div className="delegation-review-caption">
            {t('dialog.review.caption.preflight')}
          </div>
        </>
      ) : (
        <div className="settings-loading">{t('dialog.review.noPreflight')}</div>
      )}
    </section>
  );
}

function PreflightField({ label, value }: { label: string; value: string }) {
  return (
    <div className="delegation-review-field">
      <span className="delegation-review-label">{label}</span>
      <span className="delegation-review-value">{value}</span>
    </div>
  );
}

function preflightCheckTone(state: string): string {
  if (state === 'pass') return 'ok';
  if (state === 'fail') return 'bad';
  return 'warn';
}
