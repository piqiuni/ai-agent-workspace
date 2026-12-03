import { useState } from 'react';
import {
  api,
  ApiError,
  type AcpConfigOption,
  type ApprovalDecision,
  type ApprovalEvent,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import { messageOf } from './sessionEvents';

export function useSessionActions({
  hostId,
  sessionId,
  onApprovalResolved,
  onConfigOptions,
  onError,
}: {
  hostId: string | null;
  sessionId: string | null;
  onApprovalResolved: (approvalId: string) => void;
  onConfigOptions: (options: AcpConfigOption[]) => void;
  onError: (message: string) => void;
}) {
  const { t } = useT();
  const [approvalBusyId, setApprovalBusyId] = useState<string | null>(null);
  const [acpConfigBusy, setAcpConfigBusy] = useState(false);

  const decideApproval = async (approval: ApprovalEvent, decision: ApprovalDecision) => {
    if (!hostId || !sessionId || approvalBusyId) return;
    setApprovalBusyId(approval.approvalId);
    onError('');
    try {
      await api.decideApproval(hostId, sessionId, approval.approvalId, decision);
      onApprovalResolved(approval.approvalId);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) {
        onApprovalResolved(approval.approvalId);
      }
      onError(messageOf(cause, t('console.error.approval')));
    } finally {
      setApprovalBusyId(null);
    }
  };

  const updateAcpConfig = async (configId: string, value: string | boolean) => {
    if (!hostId || !sessionId || acpConfigBusy) return;
    setAcpConfigBusy(true);
    onError('');
    try {
      const result = await api.agySetConfig(hostId, sessionId, configId, value);
      onConfigOptions(result.configOptions);
    } catch (cause) {
      onError(messageOf(cause, t('console.error.stream')));
    } finally {
      setAcpConfigBusy(false);
    }
  };

  return {
    approvalBusyId,
    acpConfigBusy,
    decideApproval,
    updateAcpConfig,
  };
}
