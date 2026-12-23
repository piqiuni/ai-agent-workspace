import { StyleSheet, Text, View } from 'react-native';
import { ActivityIndicator } from 'react-native';
import { RadioTower, RefreshCw, Server, WifiOff } from 'lucide-react-native';
import { useAppShell } from '../state/AppShellContext';
import { layout, radius, spacing, typeScale } from '../theme/tokens';
import { useGatewaySource } from '../features/connect/GatewaySourceProvider';
import { connectionPhaseCopyKey } from '../features/connect/presentation';
import { InlineNotice, StatusPill } from './common';

export function GatewayHeader() {
  const { palette, copy } = useAppShell();
  const source = useGatewaySource();
  const sourceLabel =
    source.mode === 'demo'
      ? copy.connect.sourceDemo
      : source.mode === 'real-ready'
        ? copy.connect.sourceReal
        : copy.connect.sourceRealNotReady;
  const statusLabel =
    source.mode === 'real-ready'
      ? copy.connect.statusReady
      : source.mode === 'real-not-ready'
        ? source.reason in connectionPhaseCopyKey
          ? copy.connect[connectionPhaseCopyKey[source.reason as keyof typeof connectionPhaseCopyKey]]
          : copy.connect.sourceRealNotReady
        : copy.connect.sourceDemo;
  const statusTone =
    source.mode === 'real-ready'
      ? ('success' as const)
      : source.mode === 'real-not-ready' &&
          ['revoked', 'auth-rejected', 'incompatible'].includes(source.reason)
        ? ('danger' as const)
        : source.mode === 'real-not-ready'
          ? ('accent' as const)
          : ('warning' as const);
  const connectionIcon =
    source.mode === 'real-ready'
      ? RadioTower
      : source.mode === 'real-not-ready' && source.reason === 'offline'
        ? WifiOff
        : Server;
  const gatewayName =
    source.gateway?.displayName ??
    (source.mode === 'demo' ? copy.connect.sourceDemo : copy.connect.noGateway);
  const supportedCapabilities =
    source.capabilities.filter((capability) => capability.support === 'supported').length;
  const meta =
    source.mode === 'real-ready'
      ? `${source.connection.gatewayVersion} · ${supportedCapabilities} ${copy.connect.capabilities.toLowerCase()} · ${source.instanceMarker}`
      : source.mode === 'real-not-ready'
        ? source.gateway
          ? copy.connect.sourcePendingBody
          : copy.connect.sourceUnavailableBody
        : copy.connect.sourceDemoBody;
  const routeLabel =
    source.mode === 'real-ready'
      ? source.connection.routeKind === 'ssh'
        ? copy.connect.ssh
        : copy.connect.relay
      : null;

  return (
    <View>
      <View
        style={[
          styles.card,
          {
            borderColor: palette.border,
            backgroundColor: palette.surface,
          },
        ]}
        accessibilityLabel={`${copy.common.gateway}: ${gatewayName}, ${sourceLabel}, ${statusLabel}`}
      >
        <View style={[styles.iconWrap, { backgroundColor: palette.accentSoft }]}>
          {source.mode === 'real-not-ready' && source.reason === 'initializing' ? (
            <ActivityIndicator color={palette.accentText} size="small" />
          ) : (
            <Server color={palette.accentText} size={22} strokeWidth={1.9} />
          )}
        </View>
        <View style={styles.copy}>
          <View style={styles.nameRow}>
            <Text
              style={[styles.name, { color: palette.text }]}
              maxFontSizeMultiplier={1.7}
              numberOfLines={1}
            >
              {gatewayName}
            </Text>
            <StatusPill
              label={statusLabel}
              tone={statusTone}
              icon={source.mode === 'demo' ? undefined : connectionIcon}
            />
          </View>
          <Text style={[styles.meta, { color: palette.muted }]} maxFontSizeMultiplier={1.7}>
            {meta}
          </Text>
          <View style={styles.routeRow}>
            <StatusPill label={sourceLabel} tone={statusTone} />
            {routeLabel ? <StatusPill label={routeLabel} tone="accent" /> : null}
            {source.mode === 'real-ready' ? (
              <View style={styles.sync}>
                <RefreshCw color={palette.faint} size={12} strokeWidth={2} />
                <Text style={[styles.syncLabel, { color: palette.faint }]}>
                  {source.instanceMarker}
                </Text>
              </View>
            ) : null}
          </View>
        </View>
      </View>
      {source.mode === 'demo' || source.mode === 'real-not-ready' ? (
        <InlineNotice
          text={
            source.mode === 'demo'
              ? copy.connect.sourceDemoBody
              : source.error?.code === 'revoked'
                ? copy.connect.statusRevoked
                : copy.connect.sourcePendingBody
          }
          tone={source.mode === 'demo' ? 'info' : 'warning'}
          style={styles.notice}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    marginHorizontal: spacing.lg,
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.md,
  },
  iconWrap: {
    width: 42,
    height: 42,
    borderRadius: radius.card,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  nameRow: {
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  name: {
    fontSize: typeScale.body,
    lineHeight: 22,
    fontWeight: '700',
    flexShrink: 1,
  },
  meta: {
    fontSize: typeScale.caption,
    lineHeight: 18,
  },
  routeRow: {
    marginTop: 4,
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  sync: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  syncLabel: {
    fontSize: 11,
    lineHeight: 15,
  },
  notice: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
  },
});
