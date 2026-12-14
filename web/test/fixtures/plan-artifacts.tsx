import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { PlanArtifactsTab } from '../../src/views/plan/PlanArtifactsTab';
import { initLocale } from '../../src/i18n/store';
import type { ArtifactRow } from '../../src/lib/api/pmArtifacts';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';
import '../../src/styles/artifacts.css';

initLocale();
const rows: ArtifactRow[] = [2, 1].map(number => ({
  projectId: 'project', artifactId: 'artifact_fixture', canonicalRef: 'artifact-ref',
  versionId: `version-${number}`, versionRef: `version-ref-${number}`, kind: 'report',
  title: 'Release evidence', createdAt: 1797292800000 + number * 1000,
  workItemRef: null, runId: null, session: null,
  source: { workspaceId: 'workspace', relativePath: 'reports/release-evidence.md', sourceIdentity: 'fixture' },
  bytes: 72, digest: `digest-${number}`, mediaType: null, accepted: false, acceptanceEvents: [],
}));
function Fixture() {
  const [projectId, setProjectId] = React.useState('project');
  return <main style={{ maxWidth: 1100, margin: 'auto', height: '100vh', overflowY: 'auto' }}>
    <button onClick={() => setProjectId('other')}>Switch project</button>
    <PlanArtifactsTab userId="fixture-user" projectId={projectId} initialVersions={rows} />
  </main>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
