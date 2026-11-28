import type { LucideIcon } from 'lucide-react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon;
  label: string;
  iconSize?: number;
  variant?: 'ghost' | 'solid' | 'danger' | 'accent';
}

export function IconButton({
  icon,
  label,
  iconSize = 15,
  variant = 'ghost',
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
    </button>
  );
}

export function StatusDot({
  status,
  label,
}: {
  status: string;
  label?: string;
}) {
  const tone =
    status === 'online' || status === 'running'
      ? 'ok'
      : status === 'offline' || status === 'error'
        ? 'bad'
        : status === 'waiting' || status === 'disabled'
          ? 'warn'
          : 'idle';
  return (
    <span className={`status-dot status-dot--${tone}`} title={label ?? status}>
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
