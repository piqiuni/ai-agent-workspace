import { ApiError } from '../../lib/api';

export function ReviewField({
  label,
  value,
  wide = false,
}: {
  label: string;
  value: string;
  wide?: boolean;
}) {
  return (
    <div className={`delegation-review-field${wide ? ' is-wide' : ''}`}>
      <span className="delegation-review-label">{label}</span>
      <span className="delegation-review-value">{value}</span>
    </div>
  );
}

export function queueTone(state: string): string {
  if (state === 'ready') return ' chip--ok';
  if (state === 'active') return ' chip--accent';
  if (state === 'blocked_by_dependencies' || state === 'unknown') return ' chip--warn';
  return '';
}

export function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
