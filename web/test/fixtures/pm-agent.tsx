import React from 'react';
import { createRoot } from 'react-dom/client';
import { AgentProposalPanel } from '../../src/views/plan/agent/AgentProposalPanel';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';
createRoot(document.getElementById('root')!).render(
  <main style={{ maxWidth: 1000, margin: '16px auto', fontFamily: 'sans-serif' }}>
    <AgentProposalPanel projectId="project" />
  </main>,
);
