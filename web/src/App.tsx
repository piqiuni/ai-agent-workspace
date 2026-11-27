import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api, ApiError, type User } from './lib/api';
import { LoginView } from './views/LoginView';
import { ConsoleView } from './views/ConsoleView';
import { IconButton, Spinner } from './components/ui';
import { applyFontPreset, loadFontPreset } from './lib/prefs';

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [checking, setChecking] = useState(true);
  const [bootError, setBootError] = useState('');

  const checkSession = async () => {
    setChecking(true);
    setBootError('');
    try {
      const result = await api.me();
      setUser(result.user);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) {
        setUser(null);
      } else {
        setBootError(messageOf(cause, 'Could not reach the hub'));
      }
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    applyFontPreset(loadFontPreset());
    void checkSession();
  }, []);

  if (checking) {
    return (
      <div className="boot-view">
        <Spinner size={18} />
      </div>
    );
  }

  if (bootError) {
    return (
      <div className="boot-view">
        <div className="boot-error">
          <span>{bootError}</span>
          <IconButton icon={RefreshCw} label="Retry connection" onClick={() => void checkSession()} />
        </div>
      </div>
    );
  }

  if (!user) {
    return <LoginView onAuthenticated={setUser} />;
  }

  return <ConsoleView user={user} onSignedOut={() => setUser(null)} />;
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
