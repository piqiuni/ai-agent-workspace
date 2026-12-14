import { useState } from 'react';
import { Check, Eye, Search, X } from 'lucide-react';
import { pmAgentApi, type PmAgentProposal } from '../../../lib/api/pmAgent';
import { useT } from '../../../i18n/store';
import '../../../i18n/agentCatalogs';
import './agent.css';

export function AgentProposalPanel({ projectId }: { projectId: string }) {
  const { t } = useT();
  const [input, setInput] = useState('');
  const [proposal, setProposal] = useState<PmAgentProposal | null>(null);
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await work(); } catch { setError(t('pm.agent.error')); }
    finally { setBusy(false); }
  };
  const preview = () => run(async () => {
    const next = await pmAgentApi.preview(projectId, JSON.parse(input));
    setProposal(next.proposal); setResult('');
  });
  const confirm = () => run(async () => {
    if (!proposal) return;
    const key = `pm-agent:${projectId}:${proposal.id}`;
    try {
      if (localStorage.getItem(key)) { setError(t('pm.agent.unknown')); return; }
      localStorage.setItem(key, 'dispatched');
      if (localStorage.getItem(key) !== 'dispatched') throw new Error();
    } catch { setError(t('pm.agent.storage')); return; }
    // The fence intentionally survives errors and remounts; unknown requests are never replayed.
    try {
      const response = await pmAgentApi.confirm(projectId, proposal);
      setResult(JSON.stringify(response.receipt, null, 2));
      if (response.receipt.outcome === 'outcome_unknown') setError(t('pm.agent.unknown'));
    } catch { setError(t('pm.agent.unknown')); }
    setProposal(null);
  });
  return <details className="pm-agent-panel">
    <summary>{t('pm.agent.title')}</summary>
    <div className="pm-agent-controls">
      <button type="button" disabled={busy} onClick={() => void run(async () => {
        setResult(JSON.stringify(await pmAgentApi.query(projectId), null, 2));
      })}><Search size={16} />{t('pm.agent.query')}</button>
      <label>{t('pm.agent.input')}<textarea value={input} onChange={event => {
        setInput(event.target.value); setProposal(null);
      }} rows={5} spellCheck={false} /></label>
      <button type="button" disabled={busy || !input.trim()} onClick={() => void preview()}>
        <Eye size={16} />{t('pm.agent.preview')}</button>
    </div>
    {proposal && <section className="pm-agent-preview">
      <strong>{proposal.projectName}</strong>
      <div>{proposal.provider} · {t('pm.agent.host')}: {proposal.host?.name}</div>
      <div>{t('pm.agent.expiry')}: {new Date(proposal.expiresAt).toLocaleString()}</div>
      <div>{t('pm.agent.conflicts')}: {proposal.conflicts.length}</div>
      {proposal.actions.map((action, index) => <pre key={index}>{JSON.stringify(action, null, 2)}</pre>)}
      {proposal.warnings.length > 0 && <p>{t('pm.agent.document')}</p>}
      <button type="button" disabled={busy || Date.now() >= proposal.expiresAt} onClick={() => void confirm()}>
        <Check size={16} />{t('pm.agent.confirm')}</button>
      <button type="button" disabled={busy} onClick={() => void run(async () => {
        await pmAgentApi.cancel(projectId, proposal.id); setProposal(null);
      })}><X size={16} />{t('pm.agent.cancel')}</button>
    </section>}
    {error && <p role="alert">{error}</p>}
    {result && <pre className="pm-agent-result">{result}</pre>}
  </details>;
}
