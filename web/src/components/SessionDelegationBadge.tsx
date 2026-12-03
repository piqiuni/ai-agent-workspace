import { useT } from '../i18n/store';

function delegationCountLabel(count?: number): string | null {
  const numeric = typeof count === 'number' ? count : Number.NaN;
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  const bounded = Math.min(99, Math.floor(numeric));
  return numeric > 99 ? `${bounded}+` : String(bounded);
}

/** A bounded index-row badge; it never fetches a relation graph. */
export function SessionDelegationBadge({ count }: { count?: number }) {
  const { t } = useT();
  const label = delegationCountLabel(count);
  if (!label) return null;
  const title = t('rail.session.delegations', { count: label });
  return (
    <span className="session-delegations" title={title}>
      {label}
    </span>
  );
}
