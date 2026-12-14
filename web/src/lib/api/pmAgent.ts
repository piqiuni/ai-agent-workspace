import { jsonBody, request } from './core';
import type { PmAgentProposal, PmAgentQuery, PmAgentReceipt } from '../../../../server/src/pm/agentTypes';
export type { PmAgentProposal, PmAgentQuery, PmAgentReceipt };
const base = (id: string) => `/projects/${encodeURIComponent(id)}/pm/agent`;
export const pmAgentApi = {
  query: (id: string) => request<PmAgentQuery>(`${base(id)}/query`),
  preview: (id: string, input: unknown) => request<{ proposal: PmAgentProposal }>(
    `${base(id)}/preview`, { method: 'POST', ...jsonBody(input) }),
  confirm: (id: string, proposal: PmAgentProposal) => request<{ receipt: PmAgentReceipt }>(
    `${base(id)}/confirm`, { method: 'POST', ...jsonBody({
      proposalId: proposal.id, digest: proposal.digest, confirm: true,
    }) }),
  cancel: (id: string, proposalId: string) => request(`${base(id)}/${encodeURIComponent(proposalId)}`,
    { method: 'DELETE' }),
};
