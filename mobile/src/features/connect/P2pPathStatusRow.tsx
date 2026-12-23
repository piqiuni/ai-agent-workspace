import { StyleSheet, Text, View } from 'react-native';
import { StatusPill } from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { spacing, typeScale } from '../../theme/tokens';
import type { P2pPathStatusSnapshot } from '../../transport/routes/p2pPathTypes';
import { presentP2pPathStatus } from './p2pStatusPresentation';

/**
 * Strictly read-only connection path summary row. Exposes zero switches,
 * toggles, mode selectors, addresses, ports, or internal transport states.
 */
export function P2pPathStatusRow({
  status,
}: {
  readonly status: P2pPathStatusSnapshot;
}) {
  const { palette, copy } = useAppShell();
  const presentation = presentP2pPathStatus(status, copy.connect);

  return (
    <View
      style={styles.container}
      accessibilityRole="text"
      accessibilityLabel={`${copy.connect.p2pPathLabel}: ${presentation.label}. ${presentation.reason}`}
      testID="p2p-path-status-row"
    >
      <View style={styles.header}>
        <Text style={[styles.label, { color: palette.muted }]}>
          {copy.connect.p2pPathLabel}
        </Text>
        <StatusPill label={presentation.label} tone={presentation.tone} />
      </View>
      <Text style={[styles.reason, { color: palette.muted }]} numberOfLines={2}>
        {presentation.reason}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: spacing.xs,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  label: {
    fontSize: typeScale.caption,
  },
  reason: {
    fontSize: typeScale.caption,
    lineHeight: 18,
  },
});
