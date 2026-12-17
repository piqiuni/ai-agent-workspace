import { createRoot } from 'react-dom/client';
import { ExtensionsSlotView } from '../../src/views/shell/ExtensionsSlotView';
import type { PluginsDiscoveryResponse } from '../../src/lib/api';
import { initLocale } from '../../src/i18n/store';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';
import '../../src/styles/components/31-activity-shell.css';

initLocale();

const discovery: PluginsDiscoveryResponse = {
  schemaVersion: 'sovrel-plugin-v3',
  supportedSchemas: ['sovrel-plugin-v1', 'sovrel-plugin-v2', 'sovrel-plugin-v3'],
  scannedAt: 1,
  plugins: [],
  diagnostics: [],
  catalog: [
    {
      id: 'fixture-catalog',
      version: '1.0.0',
      displayName: 'Fixture Catalog',
      description: 'Declarative fixture.',
      entrySlot: 'extensions',
      capabilities: ['readonly-panel'],
      installed: false,
      manifest: {
        schemaVersion: 'sovrel-plugin-v2',
        id: 'fixture-catalog',
        version: '1.0.0',
        displayName: 'Fixture Catalog',
        description: 'Declarative fixture.',
        entrySlot: 'extensions',
        capabilities: ['readonly-panel'],
        panelSummary: 'Fixture.',
      },
    },
  ],
};

createRoot(document.getElementById('root')!).render(
  <div className="activity-canvas-body" style={{ height: '100dvh' }}>
  <ExtensionsSlotView
    activities={[]}
    onSelectActivity={() => {}}
    user={{ id: 'fixture-user', username: 'fixture', role: 'member' }}
    initialDiscovery={discovery}
    initialTab="catalog"
    autoLoad={false}
  />
  </div>,
);
