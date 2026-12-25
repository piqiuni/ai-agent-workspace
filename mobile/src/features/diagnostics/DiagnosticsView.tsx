import type { ReactNode } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { RefreshCw } from 'lucide-react-native';
import {
  ActionButton,
  InlineNotice,
  ScreenContainer,
  ScreenHeader,
  SectionHeader,
  StateView,
  StatusPill,
} from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, radius, spacing, typeScale } from '../../theme/tokens';
import type {
  MobileDiagnosticsCapabilitySummary,
  MobileDiagnosticsHostSummary,
  MobileDiagnosticsState,
  MobileGatewayHealthStatus,
} from './types';

function healthLabel(
  health: MobileGatewayHealthStatus,
  copy: ReturnType<typeof useAppShell>['copy'],
): string {
  if (health === 'healthy') return copy.diagnostics.healthHealthy;
  if (health === 'degraded') return copy.diagnostics.healthDegraded;
  return copy.diagnostics.healthOffline;
}

function hostKindLabel(
  kind: MobileDiagnosticsHostSummary['kind'],
  copy: ReturnType<typeof useAppShell>['copy'],
): string {
  switch (kind) {
    case 'local':
      return copy.diagnostics.hostKindLocal;
    case 'ssh':
      return copy.diagnostics.hostKindSsh;
    case 'ws':
      return copy.diagnostics.hostKindWs;
    case 'agent':
      return copy.diagnostics.hostKindAgent;
    case 'unknown':
      return copy.diagnostics.hostKindUnknown;
  }
}

function availabilityLabel(
  availability: MobileDiagnosticsHostSummary['availability'],
  copy: ReturnType<typeof useAppShell>['copy'],
): string {
  if (availability === 'reachable') return copy.diagnostics.hostReachable;
  if (availability === 'offline') return copy.diagnostics.hostOffline;
  return copy.diagnostics.hostUnknown;
}

function capabilitySupportLabel(
  support: MobileDiagnosticsCapabilitySummary['support'],
  copy: ReturnType<typeof useAppShell>['copy'],
): string {
  if (support === 'supported') return copy.diagnostics.capabilitySupported;
  if (support === 'unsupported') return copy.diagnostics.capabilityUnsupported;
  return copy.diagnostics.capabilityUnknown;
}

function formatUptime(
  uptimeSeconds: number,
  template: string,
): string {
  const hours = Math.floor(uptimeSeconds / 3600);
  const minutes = Math.floor((uptimeSeconds % 3600) / 60);
  return template
    .replace('{hours}', String(hours))
    .replace('{minutes}', String(minutes));
}

function MetricRow({
  label,
  value,
  last = false,
}: {
  readonly label: string;
  readonly value: string;
  readonly last?: boolean;
}) {
  const { palette } = useAppShell();
  return (
    <View
      style={[
        styles.row,
        !last && { borderBottomColor: palette.border, borderBottomWidth: layout.hairline },
      ]}
    >
      <Text style={[styles.rowLabel, { color: palette.textSecondary }]}>{label}</Text>
      <Text style={[styles.rowValue, { color: palette.text }]}>{value}</Text>
    </View>
  );
}

export function DiagnosticsView({
  state,
  onRefresh,
  backAction,
}: {
  readonly state: MobileDiagnosticsState;
  readonly onRefresh: () => void | Promise<void>;
  readonly backAction?: {
    readonly label: string;
    readonly onPress: () => void;
  };
}) {
  const { palette, copy } = useAppShell();
  const loading = state.phase === 'loading';
  const snapshot = state.snapshot;
  const refreshDisabled =
    loading ||
    state.phase === 'disposed' ||
    state.phase === 'permission-denied' ||
    state.phase === 'unsupported' ||
    state.phase === 'revoked' ||
    state.phase === 'auth-rejected' ||
    state.phase === 'incompatible';

  let body: ReactNode;
  if ((loading && !snapshot) || state.phase === 'idle') {
    body = (
      <StateView
        kind="loading"
        title={copy.diagnostics.loadingTitle}
        body={copy.diagnostics.loadingBody}
      />
    );
  } else if (state.phase === 'permission-denied') {
    body = (
      <StateView
        kind="error"
        title={copy.diagnostics.permissionTitle}
        body={copy.diagnostics.permissionBody}
      />
    );
  } else if (state.phase === 'unsupported') {
    body = (
      <StateView
        kind="error"
        title={copy.diagnostics.unsupportedTitle}
        body={copy.diagnostics.unsupportedBody}
      />
    );
  } else if (state.phase === 'revoked') {
    body = (
      <StateView
        kind="error"
        title={copy.diagnostics.revokedTitle}
        body={copy.diagnostics.revokedBody}
      />
    );
  } else if (state.phase === 'auth-rejected') {
    body = (
      <StateView
        kind="error"
        title={copy.diagnostics.authRejectedTitle}
        body={copy.diagnostics.authRejectedBody}
      />
    );
  } else if (state.phase === 'incompatible') {
    body = (
      <StateView
        kind="error"
        title={copy.diagnostics.incompatibleTitle}
        body={copy.diagnostics.incompatibleBody}
      />
    );
  } else if (state.phase === 'timeout' && !snapshot) {
    body = (
      <StateView
        kind="error"
        title={copy.diagnostics.timeoutTitle}
        body={copy.diagnostics.timeoutBody}
        action={
          <ActionButton
            label={copy.diagnostics.retry}
            icon={RefreshCw}
            onPress={() => void onRefresh()}
            testID="retry-diagnostics-timeout"
          />
        }
      />
    );
  } else if (state.phase === 'offline' && !snapshot) {
    body = (
      <StateView
        kind="offline"
        title={copy.diagnostics.offlineTitle}
        body={copy.diagnostics.offlineBody}
        action={
          <ActionButton
            label={copy.diagnostics.retry}
            icon={RefreshCw}
            onPress={() => void onRefresh()}
            testID="retry-diagnostics"
          />
        }
      />
    );
  } else if ((state.phase === 'error' && !snapshot) || !snapshot) {
    body = (
      <StateView
        kind="error"
        title={
          state.errorCode === 'diagnostics_unknown'
            ? copy.diagnostics.unknownTitle
            : copy.diagnostics.errorTitle
        }
        body={
          state.errorCode === 'diagnostics_unknown'
            ? copy.diagnostics.unknownBody
            : state.errorCode === 'diagnostics_invalid'
              ? copy.diagnostics.invalidNotice
              : copy.diagnostics.errorBody
        }
        action={
          <ActionButton
            label={copy.diagnostics.retry}
            icon={RefreshCw}
            onPress={() => void onRefresh()}
            testID="retry-diagnostics"
          />
        }
      />
    );
  } else {
    const hostsSummary = copy.diagnostics.hostsSummaryValue
      .replace('{reachable}', String(snapshot.hostSummary.reachable))
      .replace('{offline}', String(snapshot.hostSummary.offline))
      .replace('{unknown}', String(snapshot.hostSummary.unknown));
    body = (
      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.content}
      >
        {state.phase === 'stale' || state.phase === 'offline' ? (
          <View style={styles.inlineMargin}>
            <InlineNotice text={copy.diagnostics.staleNotice} tone="warning" />
          </View>
        ) : null}
        {state.errorCode === 'diagnostics_invalid' ? (
          <View style={styles.inlineMargin}>
            <InlineNotice text={copy.diagnostics.invalidNotice} tone="warning" />
          </View>
        ) : null}
        {snapshot.truncated ? (
          <View style={styles.inlineMargin}>
            <InlineNotice text={copy.diagnostics.truncatedNotice} tone="warning" />
          </View>
        ) : null}
        <View style={styles.inlineMargin}>
          <InlineNotice text={copy.diagnostics.readOnlyBoundary} tone="info" />
        </View>

        <SectionHeader title={copy.diagnostics.gatewaySection} />
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface },
          ]}
        >
          <MetricRow
            label={copy.diagnostics.healthLabel}
            value={healthLabel(snapshot.health, copy)}
          />
          <MetricRow
            label={copy.diagnostics.versionLabel}
            value={snapshot.gatewayVersion}
          />
          <MetricRow
            label={copy.diagnostics.uptimeLabel}
            value={formatUptime(snapshot.uptimeSeconds, copy.diagnostics.uptimeFormat)}
          />
          <MetricRow
            label={copy.diagnostics.servicesCountLabel}
            value={String(snapshot.serviceCount)}
          />
          <MetricRow
            label={copy.diagnostics.activeDevicesLabel}
            value={String(snapshot.activeDeviceCount)}
            last
          />
        </View>

        <SectionHeader title={copy.diagnostics.transportSection} />
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface },
          ]}
        >
          <MetricRow
            label={copy.diagnostics.relayConfigured}
            value={copy.diagnostics.relayRoutesValue.replace(
              '{count}',
              String(snapshot.transport.relayActiveRoutes),
            )}
          />
          <MetricRow
            label={copy.diagnostics.sshTransport}
            value={
              snapshot.transport.sshEnabled
                ? copy.diagnostics.enabledYes
                : copy.diagnostics.enabledNo
            }
          />
          <MetricRow
            label={copy.diagnostics.p2pTransport}
            value={
              snapshot.transport.p2pEnabled
                ? copy.diagnostics.enabledYes
                : copy.diagnostics.enabledNo
            }
          />
          <MetricRow
            label={copy.diagnostics.noiseEngine}
            value={
              snapshot.transport.noiseReady
                ? copy.diagnostics.readyYes
                : copy.diagnostics.readyNo
            }
            last
          />
        </View>

        <SectionHeader title={copy.diagnostics.hostsSection} detail={hostsSummary} />
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface },
          ]}
        >
          {snapshot.hosts.length === 0 ? (
            <Text style={[styles.emptyText, { color: palette.muted }]}>
              {copy.diagnostics.noHosts}
            </Text>
          ) : (
            snapshot.hosts.map((host, index) => (
              <View
                key={host.id}
                style={[
                  styles.listRow,
                  index < snapshot.hosts.length - 1 && {
                    borderBottomColor: palette.border,
                    borderBottomWidth: layout.hairline,
                  },
                ]}
              >
                <View style={styles.flexCopy}>
                  <Text style={[styles.rowTitle, { color: palette.text }]}>{host.name}</Text>
                  <Text style={[styles.rowSub, { color: palette.muted }]}>
                    {`${hostKindLabel(host.kind, copy)}${host.enabled ? '' : ` · ${copy.diagnostics.hostDisabled}`}`}
                  </Text>
                </View>
                <StatusPill label={availabilityLabel(host.availability, copy)} />
              </View>
            ))
          )}
        </View>

        <SectionHeader
          title={copy.diagnostics.capabilitiesSection}
          detail={copy.diagnostics.capabilitiesCount.replace(
            '{count}',
            String(snapshot.capabilities.length),
          )}
        />
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface },
          ]}
        >
          {snapshot.capabilities.length === 0 ? (
            <Text style={[styles.emptyText, { color: palette.muted }]}>
              {copy.diagnostics.noCapabilities}
            </Text>
          ) : (
            snapshot.capabilities.map((capability, index) => (
              <View
                key={capability.id}
                style={[
                  styles.listRow,
                  index < snapshot.capabilities.length - 1 && {
                    borderBottomColor: palette.border,
                    borderBottomWidth: layout.hairline,
                  },
                ]}
              >
                <View style={styles.flexCopy}>
                  <Text style={[styles.rowTitle, { color: palette.text }]}>
                    {capability.id}
                  </Text>
                  <Text style={[styles.rowSub, { color: palette.muted }]}>
                    {copy.diagnostics.capabilityMethods
                      .replace('{rev}', String(capability.revision))
                      .replace('{count}', String(capability.methodCount))}
                  </Text>
                </View>
                <StatusPill label={capabilitySupportLabel(capability.support, copy)} />
              </View>
            ))
          )}
        </View>
      </ScrollView>
    );
  }

  return (
    <ScreenContainer>
      <ScreenHeader
        title={copy.diagnostics.title}
        subtitle={copy.diagnostics.subtitle}
        backAction={backAction}
        right={
          <ActionButton
            label={copy.diagnostics.refresh}
            icon={RefreshCw}
            variant="secondary"
            compact
            disabled={refreshDisabled}
            onPress={() => void onRefresh()}
            testID="refresh-diagnostics"
          />
        }
      />
      {body}
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingBottom: spacing.xxxl,
  },
  inlineMargin: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
  },
  card: {
    marginHorizontal: spacing.lg,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    overflow: 'hidden',
  },
  row: {
    minHeight: 46,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  listRow: {
    minHeight: 54,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  flexCopy: {
    flex: 1,
    minWidth: 0,
  },
  rowLabel: {
    fontSize: typeScale.label,
    lineHeight: 19,
  },
  rowValue: {
    fontSize: typeScale.label,
    lineHeight: 19,
    fontWeight: '600',
  },
  rowTitle: {
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
    fontWeight: '600',
  },
  rowSub: {
    fontSize: 12,
    lineHeight: 18,
  },
  emptyText: {
    padding: spacing.md,
    fontSize: typeScale.label,
    lineHeight: 19,
  },
});
