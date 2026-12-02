import { useState, type FormEvent } from 'react';
import { SquareTerminal } from 'lucide-react';
import { api, ApiError, type User } from '../lib/api';
import { Spinner } from '../components/ui';
import { SETUP_USERNAME_PATTERN } from '../lib/setupForm';
import { useT } from '../i18n/store';

export function SetupView({
  onAuthenticated,
  onAlreadyConfigured,
}: {
  onAuthenticated: (user: User) => void;
  onAlreadyConfigured?: () => void;
}) {
  const { t } = useT();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [alreadyConfigured, setAlreadyConfigured] = useState(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !username.trim() || password.length < 8) return;
    if (password !== confirmPassword) {
      setError(t('auth.setup.passwordMismatch'));
      return;
    }

    setBusy(true);
    setError('');
    try {
      const result = await api.setup(username.trim(), password);
      onAuthenticated(result.user);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        setAlreadyConfigured(true);
        setError('');
      } else {
        setError(messageOf(cause, t('auth.setup.failed')));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-view">
      <form className="login-card" onSubmit={(event) => void submit(event)}>
        <div className="login-mark">
          <SquareTerminal size={18} aria-hidden="true" />
          <span>{t('auth.setup.brand')}</span>
        </div>
        <label className="field">
          <span className="field-label">{t('auth.setup.adminUsername')}</span>
          <input
            name="username"
            value={username}
            autoComplete="username"
            autoFocus
            minLength={3}
            maxLength={64}
            pattern={SETUP_USERNAME_PATTERN}
            required
            onChange={(event) => setUsername(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">{t('auth.setup.password')}</span>
          <input
            name="password"
            type="password"
            value={password}
            autoComplete="new-password"
            minLength={8}
            required
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">{t('auth.setup.confirmPassword')}</span>
          <input
            name="confirmPassword"
            type="password"
            value={confirmPassword}
            autoComplete="new-password"
            minLength={8}
            required
            onChange={(event) => setConfirmPassword(event.target.value)}
          />
        </label>
        {alreadyConfigured ? (
          <div className="field-hint">
            {t('auth.setup.alreadyConfigured')}
          </div>
        ) : null}
        {error ? <div className="field-error">{error}</div> : null}
        {alreadyConfigured && onAlreadyConfigured ? (
          <button type="button" className="button button--accent login-submit" onClick={onAlreadyConfigured}>
            {t('auth.login.submit')}
          </button>
        ) : (
          <button
            type="submit"
            className="button button--accent login-submit"
            disabled={busy || !username.trim() || password.length < 8 || !confirmPassword}
          >
            {busy ? <Spinner /> : null}
            {t('auth.setup.submit')}
          </button>
        )}
      </form>
    </div>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
