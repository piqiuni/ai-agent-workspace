import type { AppCopy } from '../../i18n/copy';
import type { ProductionEntryCondition } from './productionEntryMatrix';

export interface EntryStatePresentation {
  readonly kind: 'loading' | 'empty' | 'error' | 'offline';
  readonly title: string;
  readonly body: string;
  readonly canReconnect: boolean;
}

export function productionEntryStatePresentation(
  condition: ProductionEntryCondition,
  copy: AppCopy,
): EntryStatePresentation {
  switch (condition) {
    case 'loading':
      return {
        kind: 'loading',
        title: copy.work.loadingTitle,
        body: copy.work.loadingBody,
        canReconnect: false,
      };
    case 'offline':
      return {
        kind: 'offline',
        title: copy.work.offlineTitle,
        body: copy.work.offlineBody,
        canReconnect: true,
      };
    case 'no-gateway':
      return {
        kind: 'empty',
        title: copy.work.noGatewayTitle,
        body: copy.work.noGatewayBody,
        canReconnect: true,
      };
    case 'permission-denied':
      return {
        kind: 'error',
        title: copy.work.permissionTitle,
        body: copy.work.permissionBody,
        canReconnect: false,
      };
    case 'unsupported':
      return {
        kind: 'error',
        title: copy.work.unsupportedTitle,
        body: copy.work.unsupportedBody,
        canReconnect: false,
      };
    case 'incompatible':
      return {
        kind: 'error',
        title: copy.work.incompatibleTitle,
        body: copy.work.incompatibleBody,
        canReconnect: false,
      };
    case 'revoked':
    case 'auth-rejected':
      return {
        kind: 'error',
        title: copy.work.revokedTitle,
        body: copy.work.revokedBody,
        canReconnect: true,
      };
    case 'unknown':
      return {
        kind: 'error',
        title: copy.common.sourceUnknownTitle,
        body: copy.common.sourceUnknownBody,
        canReconnect: true,
      };
    case 'demo-disabled':
      return {
        kind: 'error',
        title: copy.common.demoPreviewDisabledTitle,
        body: copy.common.demoPreviewDisabledBody,
        canReconnect: false,
      };
    case 'gateway-ready':
    case 'demo':
      return {
        kind: 'error',
        title: copy.common.entryNotConnectedTitle,
        body: copy.common.entryNotConnectedBody,
        canReconnect: false,
      };
    case 'error':
      return {
        kind: 'error',
        title: copy.work.errorTitle,
        body: copy.work.errorBody,
        canReconnect: true,
      };
  }
}
