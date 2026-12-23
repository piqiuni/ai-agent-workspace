import { CircleAlert, CircleCheck, Server, ShieldCheck } from 'lucide-react-native';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { StatusPill } from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, radius, spacing, touchTarget } from '../../theme/tokens';
import { useGatewayConnection } from './ConnectionProvider';
import { useGatewaySource } from './GatewaySourceProvider';
import { presentP2pPathStatus } from './p2pStatusPresentation';
import { connectionPhaseCopyKey, connectionPhaseTone } from './presentation';

export function ConnectionSummaryCard({
  onPress,
}: {
  readonly onPress: () => void;
}) {
  const { palette, copy } = useAppShell();
  const { state, selectedRecord, p2pPathStatus } = useGatewayConnection();
  const source = useGatewaySource();
  const pathPresentation =
    p2pPathStatus.relayReady || p2pPathStatus.effectivePath === 'direct'
      ? presentP2pPathStatus(p2pPathStatus, copy.connect)
      : null;
  const sourceLabel =
    source.mode === 'demo'
      ? copy.connect.sourceDemo
      : source.mode === 'real-ready'
        ? copy.connect.sourceReal
        : copy.connect.sourceRealNotReady;
  const sourceTone =
    source.mode === 'demo'
      ? ('warning' as const)
      : source.mode === 'real-ready'
        ? ('success' as const)
        : ('accent' as const);
  const phaseLabel =
    source.mode === 'real-not-ready' &&
    ['initializing', 'metadata-unavailable', 'pairing-pending', 'pairing-refused', 'pairing-expired'].includes(
      source.reason,
    )
      ? sourceLabel
      : copy.connect[connectionPhaseCopyKey[state.phase]];
  const Icon =
    source.mode === 'real-ready'
      ? CircleCheck
      : state.phase === 'reconnecting' ||
          state.phase === 'offline' ||
          state.phase === 'auth-rejected' ||
          state.phase === 'incompatible' ||
          state.phase === 'revoked'
        ? CircleAlert
        : Server;
  const detail = selectedRecord
    ? `${selectedRecord.gateway.displayName} · ${
        state.route?.kind === 'ssh'
          ? copy.connect.ssh
          : state.route?.kind === 'relay'
            ? copy.connect.relay
            : copy.connect.relay
      }`
    : copy.connect.noGatewayBody;
  const supportedCapabilities = source.capabilities.filter(
    (capability) => capability.support === 'supported',
  ).length;
  const sourceDetail =
    source.mode === 'demo'
      ? copy.connect.sourceDemoBody
      : source.mode === 'real-ready'
        ? copy.connect.sourceRealReadyBody
            .replace('{capabilities}', String(supportedCapabilities))
            .replace('{marker}', source.instanceMarker)
        : source.gateway
          ? copy.connect.sourcePendingBody
          : copy.connect.sourceUnavailableBody;

  return (
    <Pressable
      onPress={onPress}
      accessibilityLabel={`${copy.connect.open}. ${phaseLabel}. ${detail}`}
      accessibilityRole="button"
      testID="open-connection-screen"
      style={({ pressed }) => [
        styles.row,
        {
          borderColor: palette.border,
          backgroundColor: pressed ? palette.surfacePressed : palette.surface,
        },
      ]}
    >
      <View
        style={[
          styles.icon,
          { backgroundColor: palette.canvasMuted },
        ]}
      >
        {state.phase === 'connecting' || state.phase === 'authenticating' ? (
          <ShieldCheck color={palette.accentText} size={20} strokeWidth={1.9} />
        ) : (
          <Icon
            color={
              connectionPhaseTone[state.phase] === 'danger'
                ? palette.danger
                : connectionPhaseTone[state.phase] === 'success'
                  ? palette.success
                  : palette.muted
            }
            size={20}
            strokeWidth={1.9}
          />
        )}
      </View>
      <View style={styles.copy}>
        <StatusPill label={sourceLabel} tone={sourceTone} />
        <StatusPill
          label={phaseLabel}
          tone={connectionPhaseTone[state.phase]}
        />
        {pathPresentation ? (
          <StatusPill label={pathPresentation.label} tone={pathPresentation.tone} />
        ) : null}
        <Text style={[styles.title, { color: palette.text }]} numberOfLines={2}>
          {detail}
        </Text>
        <Text style={[styles.detail, { color: palette.muted }]} numberOfLines={2}>
          {selectedRecord
            ? `${selectedRecord.grants.length} ${copy.connect.grants.toLowerCase()}`
            : copy.connect.open}
        </Text>
        <Text style={[styles.detail, { color: palette.muted }]} numberOfLines={3}>
          {sourceDetail}
        </Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    minHeight: touchTarget + 20,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  icon: {
    width: 36,
    height: 36,
    borderRadius: radius.card,
    alignItems: 'center',
    justifyContent: 'center',
  },
  copy: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    marginTop: 5,
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '600',
  },
  detail: {
    marginTop: 2,
    fontSize: 12,
    lineHeight: 17,
  },
});
