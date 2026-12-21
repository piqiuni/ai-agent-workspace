import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { initLocale } from '../../src/i18n/store';
import { ImageStudioView } from '../../src/views/imageStudio/ImageStudioView';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

initLocale();
createRoot(document.getElementById('root')!).render(
  <main className="image-studio-fixture">
    <ImageStudioView />
  </main>,
);
