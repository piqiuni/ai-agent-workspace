import { useState, type FormEvent } from 'react';
import { SquareTerminal } from 'lucide-react';
import { api, ApiError, type User } from '../lib/api';
import { Spinner } from '../components/ui';

export function SetupView({ onAuthenticated }: { onAuthenticated: (user: User) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !username.trim() || password.length < 8) return;
    if (password !== confirmPassword) {
      setError('Passwords do not match');
      return;
    }

    setBusy(true);
    setError('');
    try {
      const result = await api.setup(username.trim(), password);
      onAuthenticated(result.user);
    } catch (cause) {
      setError(messageOf(cause, 'Could not create the administrator account'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-view">
      <form className="login-card" onSubmit={(event) => void submit(event)}>
        <div className="login-mark">
          <SquareTerminal size={18} aria-hidden="true" />
          <span>Set up AI Agent Workspace</span>
        </div>
        <label className="field">
          <span className="field-label">Administrator username</span>
          <input
            name="username"
            value={username}
            autoComplete="username"
            autoFocus
            minLength={3}
            maxLength={64}
            pattern="[A-Za-z0-9._-]+"
            required
            onChange={(event) => setUsername(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">Password</span>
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
          <span className="field-label">Confirm password</span>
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
        {error ? <div className="field-error">{error}</div> : null}
        <button
          type="submit"
          className="button button--accent login-submit"
          disabled={busy || !username.trim() || password.length < 8 || !confirmPassword}
        >
          {busy ? <Spinner /> : null}
          Create administrator
        </button>
      </form>
    </div>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
