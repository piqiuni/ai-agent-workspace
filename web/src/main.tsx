import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles/theme.css';
import './styles/components.css';
import { configureDesktopRuntime } from './lib/desktop';

const root = document.getElementById('root');

if (!root) {
  throw new Error('Root element missing');
}

async function mount(container: HTMLElement): Promise<void> {
  await configureDesktopRuntime();
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void mount(root);
