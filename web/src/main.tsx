import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles/theme.css';
import './styles/components.css';

const root = document.getElementById('root');

if (!root) {
  throw new Error('Root element missing');
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
