import { useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  CircleAlert,
  CircleCheck,
  Fingerprint,
  Link2,
  RefreshCw,
  Server,
  ShieldCheck,
  Trash2,
  Unplug,
} from 'lucide-react-native';
import {
  ActionButton,
  InlineNotice,
  ScreenContainer,
  ScreenHeader,
  SectionHeader,
  StatusPill,
} from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, radius, spacing, touchTarget, typeScale } from '../../theme/tokens';
import {
  parsePairingPayload,
  type PairingBootstrapErrorCode,
} from './bootstrap';
import { useGatewayConnection } from './ConnectionProvider';
import { useGatewaySource } from './GatewaySourceProvider';
import { ConnectionRecoveryActions } from './ConnectionRecoveryActions';
import { P2pPathStatusRow } from './P2pPathStatusRow';
import type { PairingFlowErrorCode } from './pairingCoordinator';
import {
  connectionPhaseCopyKey,
  connectionPhaseTone,
  failureCopyKey,
  pairingErrorCopyKey,
  supportedCapabilityIds,
} from './presentation';
import type { ApprovedGatewayRecord, PairingSessionView } from './types';

function shortFingerprint(value: string): string {
  return value.length > 20 ? `${value.slice(0, 10)}…${value.slice(-8)}` : value;
}

function requestErrorCode(error: PairingBootstrapErrorCode): PairingFlowErrorCode {
  return error;
}

export function ConnectionScreen({ onClose }: { readonly onClose: () => void }) {
  const { palette, copy } = useAppShell();
  const connection = useGatewayConnection();
  const source = useGatewaySource();
  const [payload, setPayload] = useState('');
  const [parsedBootstrap, setParsedBootstrap] = useState<ReturnType<
    typeof parsePairingPayload
  > | null>(null);
  const [localError, setLocalError] = useState<PairingBootstrapErrorCode | null>(null);
  const {
    gatewayHttpPort,
    state,
    records,
    selectedRecord,
    pairingStatus,
    pairingView,
    pairingError,
    nativeRuntimeState,
    metadataStorageState,
    busy,
    beginPairing,
    probePairing,
    clearPairing,
    connect,
    disconnect,
    recoveryStatus,
    p2pPathStatus,
    recoverOnRoute,
    retryMetadataStorage,
    selectRecord,
    removeSelected,
    rotateSelectedSshRouteKey,
  } = connection;

  const phaseLabel = copy.connect[connectionPhaseCopyKey[state.phase]];
  const sourceLabel =
    source.mode === 'demo'
      ? copy.connect.sourceDemo
      : source.mode === 'real-ready'
        ? copy.connect.sourceReal
        : copy.connect.sourceRealNotReady;
  const sourceDetail =
    source.mode === 'demo'
      ? copy.connect.sourceDemoBody
      : source.mode === 'real-ready'
        ? copy.connect.sourceRealReadyBody
            .replace(
              '{capabilities}',
              String(
                source.capabilities.filter(
                  (capability) => capability.support === 'supported',
                ).length,
              ),
            )
            .replace('{marker}', source.instanceMarker)
        : source.gateway
          ? copy.connect.sourcePendingBody
          : copy.connect.sourceUnavailableBody;
  const validationMessage =
    parsedBootstrap?.ok === true
      ? copy.connect.payloadValid
      : null;
  const pairingErrorMessage =
    localError !== null
      ? copy.connect[pairingErrorCopyKey(requestErrorCode(localError))]
      : pairingError
        ? copy.connect[pairingErrorCopyKey(pairingError)]
        : null;
  const failureMessage = state.failure
    ? copy.connect[failureCopyKey(state.failure.code)]
    : null;
  const runtimeNotice =
    nativeRuntimeState === 'native_module_missing'
      ? copy.connect.runtimeNativeMissing
      : nativeRuntimeState === 'native_module_incompatible'
        ? copy.connect.runtimeNativeIncompatible
        : null;
  const metadataNotice =
    metadataStorageState === 'unavailable'
      ? copy.connect.runtimeMetadataUnavailable
      : null;
  const automaticConnectBlocked =
    recoveryStatus === 'checking' ||
    recoveryStatus === 'required' ||
    recoveryStatus === 'unavailable' ||
    recoveryStatus === 'recovering' ||
    recoveryStatus === 'failed';

  const validatePayload = useCallback((): boolean => {
    const result = parsePairingPayload(payload, Date.now(), { gatewayHttpPort });
    setParsedBootstrap(result);
    if (!result.ok) {
      setLocalError(result.error);
      return false;
    }
    setLocalError(null);
    return true;
  }, [gatewayHttpPort, payload]);

  const requestPairing = useCallback(async () => {
    if (!validatePayload()) return;
    const accepted = await beginPairing(payload);
    if (accepted) {
      setPayload('');
      setParsedBootstrap(null);
    }
  }, [beginPairing, payload, validatePayload]);

  const selectedRecordView = useMemo(
    () =>
      selectedRecord ? (
        <ApprovedGatewayCard
          record={selectedRecord}
          multipleRecords={records.length > 1}
          connecting={state.phase === 'connecting' || state.phase === 'authenticating'}
          ready={state.phase === 'ready'}
          retryable={state.phase === 'offline' || state.phase === 'suspended'}
          blocked={
            state.phase === 'auth-rejected' ||
            state.phase === 'incompatible' ||
            state.phase === 'revoked' ||
            automaticConnectBlocked
          }
          onConnect={() => void connect()}
          onDisconnect={() => void disconnect()}
          onRemove={() => void removeSelected()}
          onRotateSshKey={() => void rotateSelectedSshRouteKey()}
        />
      ) : null,
    [
      connect,
      disconnect,
      automaticConnectBlocked,
      records.length,
      removeSelected,
      rotateSelectedSshRouteKey,
      selectedRecord,
      state.phase,
    ],
  );

  return (
    <ScreenContainer>
      <ScreenHeader
        title={copy.connect.title}
        subtitle={copy.connect.subtitle}
        backAction={{ label: copy.common.back, onPress: onClose }}
      />
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View
          style={[
            styles.statusCard,
            { borderColor: palette.border, backgroundColor: palette.surface },
          ]}
        >
          <View style={styles.statusTop}>
            <StatusPill
              label={phaseLabel}
              tone={connectionPhaseTone[state.phase]}
              icon={
                state.phase === 'ready'
                  ? CircleCheck
                  : state.phase === 'connecting' || state.phase === 'authenticating'
                    ? ShieldCheck
                    : state.phase === 'offline' || state.phase === 'reconnecting'
                      ? CircleAlert
                      : Server
              }
            />
            <StatusPill
              label={sourceLabel}
              tone={
                source.mode === 'demo'
                  ? 'warning'
                  : source.mode === 'real-ready'
                    ? 'success'
                    : 'accent'
              }
            />
            {state.route ? (
              <Text style={[styles.routeText, { color: palette.muted }]}>
                {state.route.kind === 'relay' ? copy.connect.relay : copy.connect.ssh}
              </Text>
            ) : null}
          </View>
          <Text style={[styles.statusTitle, { color: palette.text }]}>
            {selectedRecord?.gateway.displayName ?? copy.connect.noGateway}
          </Text>
          <Text style={[styles.statusBody, { color: palette.muted }]}>
            {selectedRecord
              ? state.failure
                ? failureMessage
                : copy.connect.approvedBody
              : copy.connect.noGatewayBody}
          </Text>
          <Text style={[styles.statusBody, { color: palette.muted }]}>
            {sourceDetail}
          </Text>
          <P2pPathStatusRow status={p2pPathStatus} />
          {pairingStatus === 'approved' ? (
            <InlineNotice
              tone="success"
              text={`${copy.connect.approvedTitle}. ${copy.connect.approvedBody}`}
            />
          ) : null}
          {pairingErrorMessage ? (
            <InlineNotice tone="danger" text={pairingErrorMessage} />
          ) : null}
          {!pairingErrorMessage && runtimeNotice ? (
            <InlineNotice tone="danger" text={runtimeNotice} />
          ) : null}
          {!pairingErrorMessage && metadataNotice ? (
            <>
              <InlineNotice tone="danger" text={metadataNotice} />
              <ActionButton
                label={copy.connect.retryMetadataStorage}
                icon={RefreshCw}
                variant="secondary"
                onPress={() => void retryMetadataStorage()}
                disabled={busy}
                testID="retry-metadata-storage"
              />
            </>
          ) : null}
          {!pairingErrorMessage && state.failure && failureMessage ? (
            <InlineNotice tone="danger" text={failureMessage} />
          ) : null}
        </View>

        {records.length > 1 ? (
          <View style={styles.recordChoiceRow}>
            {records.map((record) => {
              const active = record.recordId === selectedRecord?.recordId;
              return (
                <Pressable
                  key={record.recordId}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => void selectRecord(record.recordId)}
                  style={[
                    styles.recordChoice,
                    {
                      borderColor: active ? palette.accent : palette.border,
                      backgroundColor: active ? palette.accentSoft : palette.surface,
                    },
                  ]}
                >
                  <Text style={{ color: active ? palette.accentText : palette.text }}>
                    {record.gateway.displayName}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {selectedRecordView}

        {selectedRecord ? (
          <ConnectionRecoveryActions
            record={selectedRecord}
            state={state}
            recoveryStatus={recoveryStatus}
            busy={busy}
            onRecoverRoute={(routeKey) => void recoverOnRoute(routeKey)}
          />
        ) : null}

        {pairingStatus === 'pending' && pairingView ? (
          <PendingApproval
            view={pairingView}
            busy={busy}
            onProbe={() => void probePairing()}
            onClear={clearPairing}
          />
        ) : null}

        {!selectedRecord && !pairingView ? (
          <View
            style={[
              styles.pairingCard,
              { borderColor: palette.border, backgroundColor: palette.surface },
            ]}
          >
            <SectionHeader title={copy.connect.payloadLabel} />
            <TextInput
              accessibilityLabel={copy.connect.payloadLabel}
              value={payload}
              onChangeText={(value) => {
                setPayload(value);
                setParsedBootstrap(null);
                setLocalError(null);
                if (pairingStatus === 'error') clearPairing();
              }}
              placeholder={copy.connect.payloadPlaceholder}
              placeholderTextColor={palette.faint}
              multiline
              textAlignVertical="top"
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              textContentType="none"
              maxLength={16_384}
              style={[
                styles.payloadInput,
                {
                  borderColor: palette.borderStrong,
                  backgroundColor: palette.canvas,
                  color: palette.text,
                },
              ]}
              testID="pairing-payload-input"
            />
            {validationMessage ? (
              <InlineNotice tone="info" text={validationMessage} />
            ) : null}
            <View style={styles.actionRow}>
              <ActionButton
                label={copy.connect.validate}
                icon={Fingerprint}
                variant="secondary"
                onPress={() => void validatePayload()}
                disabled={!payload.trim() || busy}
                testID="validate-pairing-payload"
              />
              <ActionButton
                label={copy.connect.requestPairing}
                icon={ShieldCheck}
                onPress={() => void requestPairing()}
                disabled={!payload.trim() || busy}
                testID="request-pairing"
              />
            </View>
            <Text style={[styles.boundaryText, { color: palette.muted }]}>
              {copy.connect.nativeBoundary}
            </Text>
          </View>
        ) : null}

        {selectedRecord ? (
          <DiagnosticsPanel
            diagnostics={state.diagnostics}
            grants={selectedRecord.grants.map((grant) => grant.capability)}
            capabilities={supportedCapabilityIds(state.capabilities)}
          />
        ) : null}
      </ScrollView>
    </ScreenContainer>
  );
}

function ApprovedGatewayCard({
  record,
  multipleRecords,
  connecting,
  ready,
  retryable,
  blocked,
  onConnect,
  onDisconnect,
  onRemove,
  onRotateSshKey,
}: {
  readonly record: ApprovedGatewayRecord;
  readonly multipleRecords: boolean;
  readonly connecting: boolean;
  readonly ready: boolean;
  readonly retryable: boolean;
  readonly blocked: boolean;
  readonly onConnect: () => void;
  readonly onDisconnect: () => void;
  readonly onRemove: () => void;
  readonly onRotateSshKey: () => void;
}) {
  const { palette, copy } = useAppShell();
  const relay = record.routes.find((route) => route.kind === 'relay');
  return (
    <View
      style={[
        styles.pairingCard,
        { borderColor: palette.border, backgroundColor: palette.surface },
      ]}
    >
      <SectionHeader
        title={multipleRecords ? copy.connect.gateway : record.gateway.displayName}
        detail={copy.connect.route}
      />
      <InfoLine icon={Server} label={copy.connect.gateway} value={record.gateway.displayName} />
      <InfoLine
        icon={Fingerprint}
        label={copy.connect.fingerprint}
        value={shortFingerprint(record.gateway.keyFingerprint)}
      />
      <InfoLine
        icon={Link2}
        label={copy.connect.route}
        value={relay ? copy.connect.relay : copy.connect.ssh}
      />
      <InfoLine
        icon={Unplug}
        label={copy.connect.device}
        value={`${record.deviceId.slice(-12)} · ${record.grants.length} ${copy.connect.grants.toLowerCase()}`}
      />
      <InfoLine
        icon={ShieldCheck}
        label={copy.connect.keyProtection}
        value={record.keyProtection === 'hardware-backed'
          ? copy.connect.hardwareBackedKey
          : record.keyProtection === 'os-keychain-software'
            ? copy.connect.softwareKeychainKey
            : copy.connect.softwareKeystoreKey}
      />
      <InfoLine
        icon={ShieldCheck}
        label={copy.connect.hardwareBacked}
        value={record.hardwareBacked
          ? copy.connect.hardwareBackedYes
          : copy.connect.hardwareBackedNo}
      />
      <InfoLine
        icon={Fingerprint}
        label={copy.connect.biometric}
        value={record.biometricRequired
          ? copy.connect.biometricRequired
          : copy.connect.biometricNotRequired}
      />
      <View style={styles.actionRow}>
        {ready ? (
          <ActionButton
            label={copy.connect.disconnect}
            icon={Unplug}
            variant="secondary"
            onPress={onDisconnect}
            testID="disconnect-gateway"
          />
        ) : (
          <ActionButton
            label={retryable ? copy.connect.retry : copy.connect.connect}
            icon={RefreshCw}
            variant="primary"
            onPress={onConnect}
            disabled={connecting || blocked}
            testID="connect-gateway"
          />
        )}
        {connecting ? (
          <ActivityIndicator
            accessibilityLabel={copy.connect.statusAuthenticating}
            color={palette.accentText}
          />
        ) : null}
        <ActionButton
          label={copy.connect.remove}
          icon={Trash2}
          variant="ghost"
          onPress={onRemove}
          disabled={connecting}
          testID="remove-gateway"
        />
        {record.routes.some((route) => route.kind === 'ssh') ? (
          <ActionButton
            label={copy.connect.rotateSshKey}
            icon={RefreshCw}
            variant="secondary"
            onPress={onRotateSshKey}
            disabled={connecting}
            testID="rotate-ssh-key"
          />
        ) : null}
      </View>
    </View>
  );
}

function PendingApproval({
  view,
  busy,
  onProbe,
  onClear,
}: {
  readonly view: PairingSessionView;
  readonly busy: boolean;
  readonly onProbe: () => void;
  readonly onClear: () => void;
}) {
  const { palette, copy } = useAppShell();
  return (
    <View
      style={[
        styles.pairingCard,
        { borderColor: palette.warning, backgroundColor: palette.surface },
      ]}
    >
      <SectionHeader title={copy.connect.pendingTitle} detail={copy.connect.pendingBody} />
      <InfoLine icon={Server} label={copy.connect.gateway} value={view.gatewayName} />
      <InfoLine
        icon={Fingerprint}
        label={copy.connect.fingerprint}
        value={shortFingerprint(view.gatewayFingerprint)}
      />
      <InfoLine
        icon={ShieldCheck}
        label={copy.connect.keyProtection}
        value={view.keyProtection === 'hardware-backed'
          ? copy.connect.hardwareBackedKey
          : view.keyProtection === 'os-keychain-software'
            ? copy.connect.softwareKeychainKey
            : copy.connect.softwareKeystoreKey}
      />
      <InfoLine
        icon={ShieldCheck}
        label={copy.connect.hardwareBacked}
        value={view.hardwareBacked
          ? copy.connect.hardwareBackedYes
          : copy.connect.hardwareBackedNo}
      />
      <InfoLine
        icon={Fingerprint}
        label={copy.connect.biometric}
        value={view.biometricRequired
          ? copy.connect.biometricRequired
          : copy.connect.biometricNotRequired}
      />
      <InfoLine
        icon={Link2}
        label={copy.connect.route}
        value={view.routes.some((route) => route.kind === 'relay')
          ? copy.connect.relay
          : copy.connect.ssh}
      />
      <View style={styles.capabilityWrap}>
        {view.requestedGrants.map((grant) => (
          <StatusPill key={`${grant.capability}:${grant.resource.id}`} label={grant.capability} />
        ))}
      </View>
      <View style={styles.actionRow}>
        <ActionButton
          label={copy.connect.checkApproval}
          icon={RefreshCw}
          onPress={onProbe}
          disabled={busy}
          testID="probe-pairing"
        />
        <ActionButton
          label={copy.connect.startOver}
          variant="secondary"
          onPress={onClear}
          disabled={busy}
        />
      </View>
    </View>
  );
}

function DiagnosticsPanel({
  diagnostics,
  grants,
  capabilities,
}: {
  readonly diagnostics: readonly {
    readonly at: number;
    readonly code: string;
    readonly stage: string;
    readonly retryable: boolean;
  }[];
  readonly grants: readonly string[];
  readonly capabilities: readonly string[];
}) {
  const { palette, copy } = useAppShell();
  const recent = [...diagnostics].slice(-6).reverse();
  return (
    <View
      style={[
        styles.pairingCard,
        { borderColor: palette.border, backgroundColor: palette.surface },
      ]}
    >
      <SectionHeader title={copy.connect.grants} />
      <View style={styles.capabilityWrap}>
        {grants.map((grant) => (
          <StatusPill key={grant} label={grant} tone="accent" />
        ))}
      </View>
      <SectionHeader title={copy.connect.capabilities} />
      <View style={styles.capabilityWrap}>
        {capabilities.length > 0 ? (
          capabilities.map((capability) => (
            <StatusPill key={capability} label={capability} tone="success" />
          ))
        ) : (
          <Text style={{ color: palette.muted }}>{copy.common.notConnected}</Text>
        )}
      </View>
      <SectionHeader title={copy.connect.diagnostics} />
      {recent.length === 0 ? (
        <Text style={{ color: palette.muted }}>{copy.connect.noDiagnostics}</Text>
      ) : (
        recent.map((entry, index) => (
          <Text
            key={`${entry.at}:${entry.code}:${index}`}
            style={[styles.diagnosticLine, { color: palette.muted }]}
            numberOfLines={2}
          >
            {entry.code} · {entry.stage} · {new Date(entry.at).toLocaleTimeString()}
            {entry.retryable ? ' · retryable' : ''}
          </Text>
        ))
      )}
    </View>
  );
}

function InfoLine({
  icon: Icon,
  label,
  value,
}: {
  readonly icon: typeof Server;
  readonly label: string;
  readonly value: string;
}) {
  const { palette } = useAppShell();
  return (
    <View style={styles.infoLine}>
      <Icon color={palette.muted} size={17} strokeWidth={1.9} />
      <Text style={[styles.infoLabel, { color: palette.muted }]}>{label}</Text>
      <Text
        style={[styles.infoValue, { color: palette.text }]}
        maxFontSizeMultiplier={1.7}
        numberOfLines={2}
      >
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xxxl,
    gap: spacing.lg,
  },
  statusCard: {
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    padding: spacing.lg,
    gap: spacing.sm,
  },
  statusTop: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  routeText: {
    flexShrink: 1,
    fontSize: typeScale.caption,
    textAlign: 'right',
  },
  statusTitle: {
    fontSize: typeScale.title,
    fontWeight: '700',
  },
  statusBody: {
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
  },
  recordChoiceRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  recordChoice: {
    minHeight: touchTarget,
    paddingHorizontal: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.control,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pairingCard: {
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    padding: spacing.lg,
    gap: spacing.md,
  },
  payloadInput: {
    minHeight: 142,
    borderWidth: layout.hairline,
    borderRadius: radius.control,
    padding: spacing.md,
    fontSize: 16,
    lineHeight: 22,
    fontFamily: 'monospace',
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  boundaryText: {
    fontSize: typeScale.caption,
    lineHeight: 18,
  },
  infoLine: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  infoLabel: {
    width: 112,
    fontSize: typeScale.caption,
  },
  infoValue: {
    flex: 1,
    minWidth: 0,
    fontSize: typeScale.bodySmall,
    fontWeight: '600',
  },
  capabilityWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  diagnosticLine: {
    fontFamily: 'monospace',
    fontSize: typeScale.caption,
    lineHeight: 18,
  },
});
