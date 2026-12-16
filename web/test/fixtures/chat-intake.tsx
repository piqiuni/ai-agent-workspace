import * as React from 'react';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { TranscriptItem } from '../../src/components/TranscriptItem';
import { Transcript } from '../../src/components/Transcript';
import { TurnFooterBar } from '../../src/components/transcript/TurnFooterBar';
import { TranscriptStore } from '../../src/lib/transcriptStore';
import { PmConsoleLayer } from '../../src/views/console/PmConsoleLayer';
import { IntakeInboxPanel } from '../../src/views/plan/IntakeInboxPanel';
import { api, type LogicalProject, type Turn, type WorkItem } from '../../src/lib/api';
import { initLocale } from '../../src/i18n/store';
import { useChatSourceNavigation } from '../../src/views/plan/chatSourceNavigation';
import type { SessionSummary } from '../../src/lib/api';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

initLocale();
const projects = [
  { id: 'project-a', name: 'Research', archived: false },
  { id: 'project-b', name: 'Writing', archived: false },
] as LogicalProject[];
const store = new TranscriptStore();
store.reset([{ id: 'turn', status: 'completed', items: [
  { id: 'user', type: 'userMessage', text: 'User message with selected task fragment', raw: {} },
  { id: 'assistant', type: 'agentMessage', text: 'First assistant message: investigate the regression.', raw: {} },
  { id: 'assistant-two', type: 'agentMessage', text: 'Second assistant message must stay separate.', raw: {} },
] }]);
const turn = store.getStructure()[0]!;
function Fixture() {
  const [items, setItems] = useState<WorkItem[]>([]);
  const [opened, setOpened] = useState('');
  const [sourceMode, setSourceMode] = useState('valid');
  const [active, setActive] = useState({ hostId: 'host-a', sessionId: 'session-a', provider: 'codex' });
  const unavailable = React.useCallback(() => setOpened('unavailable'), []);
  const openSource = useChatSourceNavigation({
    sessions: new Map([['host-a', sourceMode === 'missing' ? [] : [{
      hostId: 'host-a', id: 'session-a', provider: sourceMode === 'mismatch' ? 'agy' : 'codex',
    } as SessionSummary]]]),
    ...active, onUnavailable: unavailable,
    onOpen: (hostId, summary) => setActive({ hostId, sessionId: summary.id, provider: summary.provider }),
  });
  const reload = () => void api.pmBoard('project-a').then(result => setItems(result.items));
  useEffect(() => {
    reload();
    window.addEventListener('sovrel:pm-changed', reload);
    return () => window.removeEventListener('sovrel:pm-changed', reload);
  }, []);
  return <main style={{ padding: 12, maxWidth: 960, margin: 'auto' }} data-host-id="host-a" data-source-provider="codex">
    <section className="turn" data-turn-id="turn" data-source-session="session-a">
      {turn.itemIds.map(id => <TranscriptItem key={id} id={id} store={store} />)}
      <TurnFooterBar sessionId="session-a" turn={turn} store={store} />
    </section>
    <IntakeInboxPanel userId="fixture-user" project={projects[0]!} items={items} onChanged={reload}
      onSelect={item => setOpened(item.ref)} onOpenSession={source => {
        setOpened(`${source.hostId}/${source.provider}/${source.sessionId}/${source.turnId}/${source.itemId}`);
        openSource(source);
      }} />
    <select data-testid="source-mode" value={sourceMode} onChange={event => setSourceMode(event.target.value)}>
      <option value="valid">Valid</option><option value="missing">Missing</option><option value="mismatch">Mismatch</option>
    </select>
    <output data-testid="opened-source">{opened}</output>
    <PmConsoleLayer userId="fixture-user" logicalProjects={projects} workspaces={[]}
      onOpenChatSource={source => {
        setOpened(`${source.hostId}/${source.provider}/${source.sessionId}/${source.turnId}/${source.itemId}`);
        openSource(source);
      }} />
  </main>;
}
function NavigationFixture() {
  const [navStore] = useState(() => {
    const value = new TranscriptStore();
    value.reset(Array.from({ length: 100 }, (_, index) => ({
      id: `nav-${index}`, status: 'completed', startedAt: index, completedAt: index,
      items: [{ id: `message-${index}`, type: 'agentMessage', text: `Message ${index}`, raw: {} }],
    })));
    return value;
  });
  const [structure, setStructure] = useState(navStore.getStructure());
  const [sessionId, setSessionId] = useState('nav-session');
  const [provider, setProvider] = useState('codex');
  const [notice, setNotice] = useState('');
  const [loads, setLoads] = useState(0);
  const unavailable = React.useCallback(() => setNotice('unavailable'), []);
  const open = useChatSourceNavigation({
    sessions: new Map([['host-a', [{ hostId: 'host-a', id: 'nav-session', provider: 'codex' } as SessionSummary]]]),
    hostId: 'host-a', sessionId, provider, onUnavailable: unavailable,
    onOpen: (_host, summary) => { setSessionId(summary.id); setProvider(summary.provider); },
  });
  useEffect(() => navStore.setStructureListener(setStructure), [navStore]);
  const source = (turnId: string, itemId: string) => ({
    hostId: 'host-a', provider: 'codex', sessionId: 'nav-session', turnId, itemId,
  });
  const loadOlder = () => {
    setLoads(value => value + 1);
    window.setTimeout(() => {
      const older: Turn = { id: 'server-old', status: 'completed', startedAt: 0, completedAt: 0,
        items: [{ id: 'server-message', type: 'agentMessage', text: 'Older server message', raw: {} }] };
      navStore.reset([older, ...navStore.getStructure().filter(turn => turn.id !== older.id).map(turn => ({
        ...turn, items: turn.itemIds.map(id => navStore.getItem(id)!),
      }))]);
    }, 400);
  };
  return <main data-host-id="host-a" data-source-provider={provider}>
    <button data-testid="nav-window" onClick={() => open(source('nav-0', 'message-0'))}>Window</button>
    <button data-testid="nav-server" onClick={() => open(source('server-old', 'server-message'))}>Server</button>
    <button data-testid="nav-switch" onClick={() => setSessionId('elsewhere')}>Switch</button>
    <button data-testid="nav-other-provider" onClick={() => { setSessionId('other-session'); setProvider('agy'); }}>Other provider</button>
    <output data-testid="nav-active">{provider}/{sessionId}</output>
    <output data-testid="nav-notice">{notice}</output><output data-testid="nav-loads">{loads}</output>
    <div style={{ height: 600, display: 'flex' }}>
      <Transcript hostId="host-a" sessionId={sessionId} store={navStore} structure={structure}
        approvals={[]} approvalBusyId={null} onApprovalDecision={() => {}} showActivity
        hasServerOlder={loads === 0} onLoadServerHistory={loadOlder} />
    </div>
  </main>;
}
createRoot(document.getElementById('root')!).render(location.search.includes('navigation') ? <NavigationFixture /> : <Fixture />);
