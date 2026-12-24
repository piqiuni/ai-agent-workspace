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
import type { MobileServiceSummary, MobileServicesState } from './types';

function serviceStateLabel(
  service: MobileServiceSummary,
  copy: ReturnType<typeof useAppShell>['copy'],
): string {
  switch (service.state) {
    case 'available':
      return copy.services.stateAvailable;
    case 'confirmation-required':
      return copy.services.stateConfirmation;
    case 'host-offline':
      return copy.services.stateHostOffline;
    case 'permission-denied':
      return copy.services.statePermissionDenied;
  }
}

function hostAvailabilityLabel(
  availability: MobileServiceSummary['hostAvailability'],
  copy: ReturnType<typeof useAppShell>['copy'],
): string {
  if (availability === 'reachable') return copy.services.hostReachable;
  if (availability === 'offline') return copy.services.hostOffline;
  return copy.services.hostUnknown;
}

export function ServicesListView({
  state,
  onRefresh,
  backAction,
}: {
  readonly state: MobileServicesState;
  readonly onRefresh: () => void | Promise<void>;
  readonly backAction?: {
    readonly label: string;
    readonly onPress: () => void;
  };
}) {
  const { palette, copy } = useAppShell();
  const loading = state.phase === 'loading';
  const hasServices = state.services.length > 0;
  const refreshDisabled =
    loading ||
    state.phase === 'disposed' ||
    state.phase === 'permission-denied' ||
    state.phase === 'unsupported' ||
    state.phase === 'revoked' ||
    state.phase === 'auth-rejected' ||
    state.phase === 'incompatible';

  let body: ReactNode;
  if ((loading && !hasServices) || state.phase === 'idle') {
    body = (
      <StateView
        kind="loading"
        title={copy.services.loadingTitle}
        body={copy.services.loadingBody}
      />
    );
  } else if (state.phase === 'permission-denied') {
    body = (
      <StateView
        kind="error"
        title={copy.services.permissionTitle}
        body={copy.services.permissionBody}
      />
    );
  } else if (state.phase === 'unsupported') {
    body = (
      <StateView
        kind="error"
        title={copy.services.unsupportedTitle}
        body={copy.services.unsupportedBody}
      />
    );
  } else if (state.phase === 'revoked') {
    body = (
      <StateView
        kind="error"
        title={copy.services.revokedTitle}
        body={copy.services.revokedBody}
      />
    );
  } else if (state.phase === 'auth-rejected') {
    body = (
      <StateView
        kind="error"
        title={copy.services.authRejectedTitle}
        body={copy.services.authRejectedBody}
      />
    );
  } else if (state.phase === 'incompatible') {
    body = (
      <StateView
        kind="error"
        title={copy.services.incompatibleTitle}
        body={copy.services.incompatibleBody}
      />
    );
  } else if (state.phase === 'timeout' && !hasServices) {
    body = (
      <StateView
        kind="error"
        title={copy.services.timeoutTitle}
        body={copy.services.timeoutBody}
        action={
          <ActionButton
            label={copy.services.retry}
            icon={RefreshCw}
            onPress={() => void onRefresh()}
            testID="retry-services-timeout"
          />
        }
      />
    );
  } else if (state.phase === 'offline' && !hasServices) {
    body = (
      <StateView
        kind="offline"
        title={copy.services.offlineTitle}
        body={copy.services.offlineBody}
        action={
          <ActionButton
            label={copy.services.retry}
            icon={RefreshCw}
            onPress={() => void onRefresh()}
            testID="retry-services"
          />
        }
      />
    );
  } else if (state.phase === 'error' && !hasServices) {
    body = (
      <StateView
        kind="error"
        title={
          state.errorCode === 'services_unknown'
            ? copy.services.unknownTitle
            : copy.services.errorTitle
        }
        body={
          state.errorCode === 'services_unknown'
            ? copy.services.unknownBody
            : state.errorCode === 'services_invalid'
              ? copy.services.invalidNotice
              : copy.services.errorBody
        }
        action={
          <ActionButton
            label={copy.services.retry}
            icon={RefreshCw}
            onPress={() => void onRefresh()}
            testID="retry-services"
          />
        }
      />
    );
  } else if (state.phase === 'empty') {
    body = (
      <StateView
        kind="empty"
        title={copy.services.emptyTitle}
        body={copy.services.emptyBody}
      />
    );
  } else {
    const countDetail = copy.services.countLabel
      .replace('{shown}', String(state.services.length))
      .replace('{total}', String(state.totalCount));
    body = (
      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.content}
      >
        {state.phase === 'stale' || state.phase === 'offline' ? (
          <View style={styles.inlineMargin}>
            <InlineNotice text={copy.services.staleNotice} tone="warning" />
          </View>
        ) : null}
        {state.errorCode === 'services_invalid' ? (
          <View style={styles.inlineMargin}>
            <InlineNotice text={copy.services.invalidNotice} tone="warning" />
          </View>
        ) : null}
        {state.truncated ? (
          <View style={styles.inlineMargin}>
            <InlineNotice text={copy.services.truncatedNotice} tone="warning" />
          </View>
        ) : null}
        <View style={styles.inlineMargin}>
          <InlineNotice text={copy.services.readOnlyBoundary} tone="info" />
        </View>
        <SectionHeader title={copy.services.listTitle} detail={countDetail} />
        <View style={styles.list}>
          {state.services.map((service) => (
            <View
              key={service.id}
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
              testID={`service-${service.id}`}
            >
              <View style={styles.cardHead}>
                <Text
                  style={[styles.cardTitle, styles.flexCopy, { color: palette.text }]}
                  maxFontSizeMultiplier={1.7}
                >
                  {service.label}
                </Text>
                <StatusPill label={serviceStateLabel(service, copy)} />
              </View>
              <Text style={[styles.cardMeta, { color: palette.textSecondary }]}>
                {`${copy.services.hostLabel}: ${service.hostName} · ${hostAvailabilityLabel(service.hostAvailability, copy)}`}
              </Text>
              <Text style={[styles.cardDetail, { color: palette.muted }]}>
                {`${copy.services.portLabel.replace('{port}', String(service.port))} · ${service.canOpen ? copy.services.canOpenYes : copy.services.canOpenNo}`}
              </Text>
            </View>
          ))}
        </View>
      </ScrollView>
    );
  }

  return (
    <ScreenContainer>
      <ScreenHeader
        title={copy.services.title}
        subtitle={copy.services.subtitle}
        backAction={backAction}
        right={
          <ActionButton
            label={copy.services.refresh}
            icon={RefreshCw}
            variant="secondary"
            compact
            disabled={refreshDisabled}
            onPress={() => void onRefresh()}
            testID="refresh-services"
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
  list: {
    paddingHorizontal: spacing.lg,
    gap: spacing.sm,
  },
  card: {
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    gap: spacing.xs,
  },
  cardHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  flexCopy: {
    flex: 1,
    minWidth: 0,
  },
  cardTitle: {
    fontSize: typeScale.body,
    lineHeight: 22,
    fontWeight: '700',
  },
  cardMeta: {
    fontSize: typeScale.label,
    lineHeight: 19,
  },
  cardDetail: {
    fontSize: 12,
    lineHeight: 18,
  },
});
