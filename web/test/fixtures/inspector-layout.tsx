import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { GitDiffPanel } from '../../src/components/GitDiffPanel';
import { RightFileTabsPane } from '../../src/components/RightFileTabsPane';
import { ServicePanel } from '../../src/components/ServicePanel';
import { TerminalPanel } from '../../src/components/TerminalPanel';
import { setLocale } from '../../src/i18n/store';
import { mediaTabIdOf, removeMediaTab } from '../../src/lib/mediaTabs';
import type { MediaRef } from '../../src/lib/api';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

const params = new URLSearchParams(location.search);
setLocale(params.get('locale') === 'zh-CN' ? 'zh-CN' : 'en-US');
document.documentElement.dataset.theme = params.get('theme') ?? 'dark';
document.documentElement.style.setProperty('--artifact-width', '260px');
const longName = 'workspace-with-long-subproject-names-'.repeat(4);
const noop = () => {};
const files: MediaRef[] = ['one', 'two', 'three'].map(name => ({
  kind: 'image', path: `/repo/${longName}/${name}.png`, name: `${name}.png`, media: name,
  url: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1400"><rect width="800" height="1400" fill="teal"/></svg>')}#${name}`,
}));

function FilePreview() {
  const [value, setValue] = useState({ tabs: files, activeTabId: mediaTabIdOf(files[0]!) as string | null });
  return <aside className="artifact-panel"><div className="artifact-scroll">
    <RightFileTabsPane {...value} hostId="host" hostKind="local"
      onSelectTab={id => setValue({ ...value, activeTabId: id })}
      onCloseTab={id => setValue(removeMediaTab(value.tabs, value.activeTabId, id))}
      onCloseOtherTabs={noop} />
  </div></aside>;
}

const panels = {
  files: <FilePreview />,
  terminal: <TerminalPanel hostId={null} sessionId={null} cwd={null} hostKind={null} onClose={noop} />,
  services: <ServicePanel hosts={[]} activeServiceId="1" onOpenService={noop} onClose={noop}
    services={['1', '2'].map(id => ({ id, label: `${longName}${id}`, port: 60123, hostId: longName,
      url: `/svc/${id}/`, createdAt: 0, lastUsedAt: null }))} />,
  git: <GitDiffPanel hostId="host" cwd="/repo" onClose={noop}
    initialStatus={{ isGitRepo: true, repoRoot: '/repo', branch: longName, upstream: null, ahead: 129, behind: 88,
      staged: [], unstaged: Array(123).fill({ path: 'a.ts', status: 'M' }), untracked: [], totalChanged: 123 }}
    initialDiff={{ isGitRepo: true, scope: 'unstaged', baseRef: null, totalAdditions: 4200, totalDeletions: 999,
      truncated: false, files: [{ path: `${longName}/index.ts`, status: 'M', additions: 4200, deletions: 999,
        binary: false, truncated: false, diff: `@@ -1 +1 @@\n-${longName}\n+${longName}` }] }} />,
};
createRoot(document.getElementById('root')!).render(panels[params.get('panel') as keyof typeof panels]);
