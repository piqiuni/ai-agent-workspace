import { StyleSheet, View } from 'react-native';
import { RefreshCw } from 'lucide-react-native';
import { ActionButton, InlineNotice } from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { spacing } from '../../theme/tokens';
import { mobileRouteKey } from '../../transport/routes/routeSelection';
import type { ConnectionRecoveryStatus } from './connectionRecovery';
import type { ApprovedGatewayRecord, ConnectionState } from './types';

export function ConnectionRecoveryActions({
  record,
  state,
  recoveryStatus,
  busy,
  onRecoverRoute,
}: {
  readonly record: ApprovedGatewayRecord;
  readonly state: ConnectionState;
  readonly recoveryStatus: ConnectionRecoveryStatus;
  readonly busy: boolean;
  readonly onRecoverRoute: (routeKey: string) => void;
}) {
  const { copy } = useAppShell();
  const authenticated =
    state.lastConnectedAt !== undefined && state.userScope !== undefined;
  const degraded =
    state.phase === 'offline' ||
    state.phase === 'reconnecting' ||
    state.phase === 'suspended';
  const offerRoutes =
    authenticated &&
    (degraded ||
      recoveryStatus === 'required' ||
      recoveryStatus === 'unavailable' ||
      recoveryStatus === 'failed');
  const notice =
    recoveryStatus === 'recovering'
      ? copy.connect.recoveryInProgress
      : recoveryStatus === 'required'
        ? copy.connect.errorWriteOutcomeUnknown
        : recoveryStatus === 'unavailable'
          ? copy.connect.errorRecoveryUnavailable
          : recoveryStatus === 'failed'
            ? copy.connect.errorRecoveryFailed
            : null;
  if (!offerRoutes && !notice) return null;

  const disabled =
    busy ||
    recoveryStatus === 'checking' ||
    recoveryStatus === 'recovering';
  return (
    <View style={styles.container}>
      {notice ? (
        <InlineNotice
          tone={
            recoveryStatus === 'unavailable' || recoveryStatus === 'failed'
              ? 'danger'
              : recoveryStatus === 'recovering'
                ? 'info'
                : 'warning'
          }
          text={notice}
        />
      ) : null}
      {offerRoutes ? (
        <View style={styles.actions}>
          {record.routes.map((route, index) => {
            const routeKey = mobileRouteKey(route);
            return (
              <ActionButton
                key={routeKey}
                label={
                  route.kind === 'relay'
                    ? copy.connect.recoverRelay
                    : copy.connect.recoverSsh
                }
                icon={RefreshCw}
                variant="secondary"
                onPress={() => onRecoverRoute(routeKey)}
                disabled={disabled}
                testID={`recover-route-${route.kind}-${index}`}
              />
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: spacing.sm,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
});
