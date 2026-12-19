import { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { ActivityIndicator } from 'react-native';
import { RadioTower, RefreshCw, Server, WifiOff } from 'lucide-react-native';
import { useAppShell } from '../state/AppShellContext';
import { layout, radius, spacing, typeScale } from '../theme/tokens';
import { scenarioById } from '../domain/scenarios';
import { InlineNotice, StatusPill } from './common';

export function GatewayHeader() {
  const { palette, copy, scenarioId } = useAppShell();
  const scenario = scenarioById(scenarioId);
  const connection = useMemo(() => {
    if (scenario.id === 'loading') {
      return {
        label: copy.common.notConnected,
        tone: 'accent' as const,
        icon: undefined,
      };
    }
    if (scenario.id === 'offline') {
      return {
        label: copy.common.offline,
        tone: 'warning' as const,
        icon: WifiOff,
      };
    }
    return {
      label: copy.common.online,
      tone: 'success' as const,
      icon: RadioTower,
    };
  }, [copy, scenario.id]);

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
        accessibilityLabel={`${copy.common.gateway}: Studio PC, ${connection.label}, Relay`}
      >
        <View style={[styles.iconWrap, { backgroundColor: palette.accentSoft }]}>
          {scenario.id === 'loading' ? (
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
              Studio PC
            </Text>
            <StatusPill label={connection.label} tone={connection.tone} icon={connection.icon} />
          </View>
          <Text style={[styles.meta, { color: palette.muted }]} maxFontSizeMultiplier={1.7}>
            {scenario.connectionPhase === 'ready'
              ? 'Sovrel 0.1.73 · Synced just now'
              : scenario.connectionPhase === 'connecting'
                ? 'Authenticating and loading capabilities'
                : scenario.connectionPhase === 'offline'
                  ? 'Cached snapshot · writes disabled'
                  : 'Connection requires attention'}
          </Text>
          <View style={styles.routeRow}>
            <StatusPill label="Relay · encrypted" tone="accent" />
            {scenario.connectionPhase === 'ready' ? (
              <View style={styles.sync}>
                <RefreshCw color={palette.faint} size={12} strokeWidth={2} />
                <Text style={[styles.syncLabel, { color: palette.faint }]}>Synced just now</Text>
              </View>
            ) : null}
          </View>
        </View>
      </View>
      {scenario.id === 'offline' ? (
        <InlineNotice
          text={copy.work.cachedLabel}
          tone="warning"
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
