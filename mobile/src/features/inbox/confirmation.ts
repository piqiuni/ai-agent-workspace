import { Alert } from 'react-native';
import type { AppCopy } from '../../i18n/copy';
import type { InboxConfirmationProvider } from './types';

export function createInboxConfirmationProvider(copy: AppCopy): InboxConfirmationProvider {
  return {
    confirm(input) {
      return new Promise((resolve) => {
        let settled = false;
        const finish = (approved: boolean) => {
          if (settled) return;
          settled = true;
          resolve({
            approved,
            evidence: approved ? `local-confirmation:${input.operationId}` : null,
          });
        };
        Alert.alert(copy.inbox.confirmTitle, copy.inbox.highRisk, [
          {
            text: copy.inbox.confirmCancel,
            style: 'cancel',
            onPress: () => finish(false),
          },
          {
            text: copy.inbox.confirmContinue,
            style: 'default',
            onPress: () => finish(true),
          },
        ], {
          cancelable: true,
          onDismiss: () => finish(false),
        });
      });
    },
  };
}
