import * as React from 'react';
import type { LucideIcon } from 'lucide-react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon;
  label: string;
  iconSize?: number;
  variant?: 'ghost' | 'solid' | 'danger' | 'accent';
  badge?: number;
}

export function IconButton({
  icon,
  label,
  iconSize = 15,
  variant = 'ghost',
  badge,
  className,
  ...rest
}: IconButtonProps) {
  const Glyph = icon;
  return (
    <button
      type="button"
      className={`icon-button icon-button--${variant}${className ? ` ${className}` : ''}`}
      aria-label={label}
      title={label}
      {...rest}
    >
      <Glyph aria-hidden="true" size={iconSize} />
      {badge && badge > 0 ? (
        <span className="icon-button__badge" aria-hidden="true">
          {badge > 99 ? '99+' : badge}
        </span>
      ) : null}
    </button>
  );
}

export function StatusDot({
  status,
  label,
  ariaLabel,
}: {
  status: string;
  label?: string;
  ariaLabel?: string;
}) {
  const tone =
    status === 'online' || status === 'running'
      ? 'ok'
      : status === 'offline' || status === 'error'
        ? 'bad'
        : status === 'waiting' ||
            status === 'disabled' ||
            status === 'degraded' ||
            status === 'auth-required' ||
            status === 'auth_required'
          ? 'warn'
          : 'idle';
  const resolvedTitle = label || ariaLabel || status;
  return (
    <span
      className={`status-dot status-dot--${tone}`}
      title={resolvedTitle}
      aria-label={!label && ariaLabel ? ariaLabel : undefined}
    >
      <span className="status-dot__dot" aria-hidden="true" />
      {label ? <span>{label}</span> : null}
    </span>
  );
}

export function EmptyState({
  children,
  action,
}: {
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <span>{children}</span>
      {action ? <span className="empty-state__action">{action}</span> : null}
    </div>
  );
}

export function FieldError({ children }: { children: ReactNode }) {
  if (!children) return null;
  return <div className="field-error">{children}</div>;
}

export function Spinner({ size = 14 }: { size?: number }) {
  return <span className="spinner" style={{ width: size, height: size }} aria-hidden="true" />;
}
