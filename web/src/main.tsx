import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { BootstrapFailureView } from './views/BootstrapFailureView';
import 'misans-vf/lib/MiSans.min.css';
import './styles/theme.css';
import './styles/components.css';
import { configureDesktopRuntime } from './lib/desktop';
import { initTheme } from './lib/prefs';
import { initLocale, tNow } from './i18n/store';
import { attachBrowserPwaListeners, pwaUpdateController } from './lib/pwaUpdate';

const root = document.getElementById('root');

if (!root) {
  throw new Error('Root element missing');
}

initTheme();
initLocale();
attachBrowserPwaListeners(pwaUpdateController);

async function mount(container: HTMLElement): Promise<void> {
  let startupError = '';
  try {
    await configureDesktopRuntime();
  } catch (cause) {
    startupError = cause instanceof Error ? cause.message : String(cause);
    console.error('Desktop runtime failed to initialize', cause);
  }
  try {
    createRoot(container).render(
      <StrictMode>
        {startupError ? <BootstrapFailureView detail={startupError} /> : <App />}
      </StrictMode>,
    );
  } catch (cause) {
    console.error('Application root failed to mount', cause);
    container.textContent = tNow('auth.boot.startupFailed');
  }
}

async function registerOfflineShell(): Promise<void> {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  try {
    await pwaUpdateController.registerServiceWorker('/sw.js');
  } catch (cause) {
    console.warn('Offline app shell could not be registered', cause);
  }
}

void mount(root);
void registerOfflineShell();
