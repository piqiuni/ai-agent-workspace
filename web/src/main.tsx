import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles/theme.css';
import './styles/components.css';
import { configureDesktopRuntime } from './lib/desktop';
import { initTheme } from './lib/prefs';
import { initLocale } from './i18n/store';
import { attachBrowserPwaListeners, pwaUpdateController } from './lib/pwaUpdate';

const root = document.getElementById('root');

if (!root) {
  throw new Error('Root element missing');
}

initTheme();
initLocale();
attachBrowserPwaListeners(pwaUpdateController);

async function mount(container: HTMLElement): Promise<void> {
  await configureDesktopRuntime();
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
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
