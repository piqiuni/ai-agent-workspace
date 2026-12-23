import {
  Alert,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  CircleAlert,
  Download,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  Play,
  Share2,
  Volume2,
} from 'lucide-react-native';
import {
  ActionButton,
  InlineNotice,
  StateView,
  StatusPill,
} from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, radius, spacing, typeScale } from '../../theme/tokens';
import type { ArtifactController } from './artifactController';
import {
  artifactFailureText,
  artifactKindText,
  artifactStateErrorTitle,
  formatDuration,
  formatTemplate,
  intentDenyText,
  serviceFailureText,
} from './artifactPresentation';
import type {
  ArtifactIntent,
  ArtifactIntentResult,
  ArtifactState,
  DownloadedArtifactReceipt,
  ProjectedArtifact,
  ProjectedService,
  ServiceOpenMode,
} from './types';

function frameHeight(aspectRatio: number | null): number {
  if (!aspectRatio) return 140;
  return Math.min(220, Math.max(112, Math.round(180 / aspectRatio)));
}

export function ArtifactPreviewPanel({
  state,
  controller,
  receipts = {},
  onIntent,
  onNotice,
}: {
  readonly state: ArtifactState;
  readonly controller: ArtifactController | null;
  readonly receipts?: Readonly<Record<string, DownloadedArtifactReceipt>>;
  readonly onIntent?: (intent: ArtifactIntent) => void;
  readonly onNotice?: (message: string) => void;
}) {
  const { palette, copy } = useAppShell();
  const snapshot = state.snapshot;

  if (!snapshot) {
    if (
      state.phase === 'error' ||
      state.phase === 'offline' ||
      state.phase === 'disposed'
    ) {
      return (
        <StateView
          kind={state.phase === 'offline' ? 'offline' : 'error'}
          title={artifactStateErrorTitle(state.errorCode, copy.artifacts)}
          body={
            state.phase === 'offline'
              ? copy.artifacts.offline
              : copy.artifacts.errorBody
          }
        />
      );
    }
    return (
      <StateView
        kind="loading"
        title={copy.artifacts.loading}
        body={copy.artifacts.loadingBody}
      />
    );
  }

  if (snapshot.artifacts.length === 0 && snapshot.services.length === 0) {
    if (snapshot.truncated) {
      return (
        <View style={styles.container} testID="artifact-preview-panel">
          <InlineNotice text={copy.artifacts.truncated} tone="warning" />
        </View>
      );
    }
    return (
      <StateView
        kind="empty"
        title={copy.artifacts.emptyTitle}
        body={copy.artifacts.emptyBody}
      />
    );
  }

  const handleResult = (result: ArtifactIntentResult) => {
    if (!result.ok) {
      onNotice?.(intentDenyText(result.reason, copy.artifacts));
      return;
    }
    if (result.intent.kind === 'download-artifact') {
      onNotice?.(copy.artifacts.downloadPrepared);
    } else if (result.intent.kind === 'share-artifact') {
      onNotice?.(copy.artifacts.sharePrepared);
    } else {
      onNotice?.(copy.artifacts.openPrepared);
    }
    onIntent?.(result.intent);
  };

  const requestEmbed = (artifact: ProjectedArtifact) => {
    if (!controller) return;
    handleResult(
      controller.createArtifactEmbedIntent(artifact.id, { userInitiated: true }),
    );
  };

  const requestDownload = (artifact: ProjectedArtifact) => {
    if (!controller) return;
    handleResult(
      controller.createDownloadIntent(artifact.id, { userInitiated: true }),
    );
  };

  const requestShare = (
    artifact: ProjectedArtifact,
    receipt: DownloadedArtifactReceipt,
  ) => {
    if (!controller) return;
    handleResult(
      controller.createShareIntent(artifact.id, receipt, { userInitiated: true }),
    );
  };

  const requestService = (service: ProjectedService, mode: ServiceOpenMode) => {
    if (!controller) return;
    const execute = (confirmed: boolean) => {
      handleResult(
        controller.createServiceOpenIntent(service.id, {
          mode,
          userInitiated: true,
          confirmed,
        }),
      );
    };
    const needsConfirmation =
      service.state === 'confirmation-required' || mode === 'host-browser';
    if (!needsConfirmation) {
      execute(false);
      return;
    }
    Alert.alert(
      copy.artifacts.serviceConfirmTitle,
      mode === 'embedded'
        ? copy.artifacts.serviceConfirmEmbedded
        : copy.artifacts.serviceConfirmHost,
      [
        { text: copy.artifacts.confirmCancel, style: 'cancel' },
        {
          text: copy.artifacts.confirmOpen,
          onPress: () => execute(true),
        },
      ],
    );
  };

  const ready = state.phase === 'ready';

  return (
    <View style={styles.container} testID="artifact-preview-panel">
      {state.phase === 'offline' ? (
        <InlineNotice text={copy.artifacts.offline} tone="warning" />
      ) : null}
      {snapshot.truncated ? (
        <InlineNotice text={copy.artifacts.truncated} tone="warning" />
      ) : null}

      {snapshot.artifacts.length > 0 ? (
        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: palette.muted }]} maxFontSizeMultiplier={1.6}>
            {copy.artifacts.previewTitle}
          </Text>
          {snapshot.artifacts.map((artifact) => {
            const receipt = receipts[artifact.id];
            const title = artifact.title ?? copy.artifacts.previewUnavailable;
            const kindLabel = artifactKindText(artifact, copy.artifacts);
            const failure = artifact.kind === 'failure';
            const reservedHeight =
              artifact.kind === 'failure' &&
              artifact.previousKind !== null &&
              artifact.previousKind !== 'document'
                ? frameHeight(artifact.reservedAspectRatio)
                : null;

            return (
              <View
                key={artifact.id}
                testID={`artifact-card-${artifact.id}`}
                style={[
                  styles.card,
                  {
                    backgroundColor: palette.surface,
                    borderColor: failure ? palette.warning : palette.border,
                  },
                ]}
              >
                <View style={styles.cardHeader}>
                  <View style={styles.cardTitleCopy}>
                    <Text
                      style={[styles.cardTitle, { color: palette.text }]}
                      maxFontSizeMultiplier={1.8}
                    >
                      {title}
                    </Text>
                    <Text
                      style={[styles.cardMeta, { color: palette.muted }]}
                      maxFontSizeMultiplier={1.6}
                    >
                      {kindLabel}
                      {artifact.kind !== 'failure' && artifact.byteLength > 0
                        ? ` · ${formatTemplate(copy.artifacts.fileSize, {
                            kilobytes: Math.max(
                              1,
                              Math.round(artifact.byteLength / 1_024),
                            ),
                          })}`
                        : ''}
                    </Text>
                  </View>
                  <StatusPill
                    label={kindLabel}
                    tone={failure ? 'warning' : 'neutral'}
                  />
                </View>

                {artifact.kind === 'failure' ? (
                  <View
                    style={[
                      styles.failurePlaceholder,
                      {
                        minHeight: reservedHeight ?? 72,
                        backgroundColor: palette.warningSoft,
                        borderColor: palette.warning,
                      },
                    ]}
                  >
                    <CircleAlert color={palette.warning} size={24} strokeWidth={2} />
                    <Text
                      style={[styles.failureText, { color: palette.warning }]}
                      maxFontSizeMultiplier={1.8}
                    >
                      {artifactFailureText(artifact.reason, copy.artifacts)}
                    </Text>
                  </View>
                ) : null}

                {artifact.kind === 'image' ? (
                  <View
                    style={[
                      styles.mediaFrame,
                      {
                        height: frameHeight(artifact.aspectRatio),
                        backgroundColor: palette.canvasMuted,
                        borderColor: palette.border,
                      },
                    ]}
                  >
                    <ImageIcon color={palette.accentText} size={30} strokeWidth={1.8} />
                    {artifact.width !== null && artifact.height !== null ? (
                      <Text style={[styles.mediaMeta, { color: palette.muted }]}>
                        {formatTemplate(copy.artifacts.dimensions, {
                          width: artifact.width,
                          height: artifact.height,
                        })}
                      </Text>
                    ) : null}
                  </View>
                ) : null}

                {artifact.kind === 'media' ? (
                  <View
                    style={[
                      styles.mediaFrame,
                      {
                        height:
                          artifact.mediaKind === 'video'
                            ? frameHeight(artifact.aspectRatio)
                            : 72,
                        backgroundColor: palette.canvasMuted,
                        borderColor: palette.border,
                      },
                    ]}
                  >
                    {artifact.mediaKind === 'video' ? (
                      <Play color={palette.accentText} size={28} strokeWidth={1.8} />
                    ) : (
                      <Volume2 color={palette.accentText} size={28} strokeWidth={1.8} />
                    )}
                    {artifact.durationMs !== null ? (
                      <Text style={[styles.mediaMeta, { color: palette.muted }]}>
                        {formatTemplate(copy.artifacts.duration, {
                          seconds: formatDuration(artifact.durationMs),
                        })}
                      </Text>
                    ) : null}
                  </View>
                ) : null}

                {artifact.kind === 'document' &&
                artifact.presentation !== 'pdf' &&
                artifact.previewText !== null ? (
                  <>
                    <View
                      style={[
                        styles.documentPreview,
                        {
                          backgroundColor: palette.codeSurface,
                          borderColor: palette.border,
                        },
                      ]}
                    >
                      <ScrollView
                        nestedScrollEnabled
                        showsVerticalScrollIndicator
                        style={styles.documentScroll}
                      >
                        <Text
                          selectable
                          style={[styles.documentText, { color: palette.codeText }]}
                          maxFontSizeMultiplier={1.8}
                        >
                          {artifact.previewText}
                        </Text>
                      </ScrollView>
                    </View>
                    {artifact.textTruncated ? (
                      <InlineNotice text={copy.artifacts.textTruncated} tone="warning" />
                    ) : null}
                  </>
                ) : null}

                {artifact.kind === 'document' && artifact.presentation === 'pdf' ? (
                  <View
                    style={[
                      styles.mediaFrame,
                      {
                        height: 84,
                        backgroundColor: palette.canvasMuted,
                        borderColor: palette.border,
                      },
                    ]}
                  >
                    <FileText color={palette.accentText} size={28} strokeWidth={1.8} />
                    <Text style={[styles.mediaMeta, { color: palette.muted }]}>
                      {copy.artifacts.pdf}
                    </Text>
                  </View>
                ) : null}

                {!failure ? (
                  <View style={styles.actions}>
                    <ActionButton
                      label={copy.artifacts.openPreview}
                      icon={ExternalLink}
                      variant="secondary"
                      compact
                      disabled={!ready}
                      onPress={() => requestEmbed(artifact)}
                      testID={`artifact-open-${artifact.id}`}
                    />
                    <ActionButton
                      label={copy.artifacts.download}
                      icon={Download}
                      variant="secondary"
                      compact
                      disabled={!ready}
                      onPress={() => requestDownload(artifact)}
                      testID={`artifact-download-${artifact.id}`}
                    />
                    {receipt ? (
                      <ActionButton
                        label={copy.artifacts.share}
                        icon={Share2}
                        variant="ghost"
                        compact
                        disabled={!ready || receipt.status !== 'ready'}
                        onPress={() => requestShare(artifact, receipt)}
                        testID={`artifact-share-${artifact.id}`}
                      />
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}

      <View style={styles.section}>
        <Text style={[styles.sectionLabel, { color: palette.muted }]} maxFontSizeMultiplier={1.6}>
          {copy.artifacts.services}
        </Text>
        {snapshot.services.length === 0 ? (
          <Text style={[styles.emptyServices, { color: palette.muted }]} maxFontSizeMultiplier={1.7}>
            {copy.artifacts.noServices}
          </Text>
        ) : (
          snapshot.services.map((service) => {
            const usable =
              service.state === 'available' ||
              service.state === 'confirmation-required';
            return (
              <View
                key={service.id}
                testID={`service-card-${service.id}`}
                style={[
                  styles.card,
                  {
                    backgroundColor: palette.surface,
                    borderColor: usable ? palette.border : palette.warning,
                  },
                ]}
              >
                <View style={styles.cardHeader}>
                  <View style={styles.cardTitleCopy}>
                    <Text
                      style={[styles.cardTitle, { color: palette.text }]}
                      maxFontSizeMultiplier={1.8}
                    >
                      {service.label ?? copy.artifacts.serviceUnavailable}
                    </Text>
                    <Text
                      style={[styles.cardMeta, { color: palette.muted }]}
                      maxFontSizeMultiplier={1.6}
                    >
                      {[service.hostLabel, service.originLabel]
                        .filter(Boolean)
                        .join(' · ')}
                    </Text>
                  </View>
                  <StatusPill
                    label={
                      service.state === 'available'
                        ? copy.artifacts.serviceReady
                        : service.state === 'confirmation-required'
                          ? copy.artifacts.serviceNeedsConfirmation
                          : copy.artifacts.serviceUnavailable
                    }
                    tone={
                      service.state === 'available'
                        ? 'success'
                        : service.state === 'confirmation-required'
                          ? 'warning'
                          : 'danger'
                    }
                  />
                </View>

                {!usable ? (
                  <InlineNotice
                    text={serviceFailureText(service, copy.artifacts)}
                    tone="warning"
                  />
                ) : null}

                {usable && service.modes.includes('embedded') ? (
                  service.embedSecurity === 'isolated-origin' ? (
                    <ActionButton
                      label={copy.artifacts.openPreview}
                      icon={ExternalLink}
                      variant="secondary"
                      compact
                      disabled={!ready}
                      onPress={() => requestService(service, 'embedded')}
                      testID={`service-embed-${service.id}`}
                    />
                  ) : (
                    <InlineNotice text={copy.artifacts.embeddedBlocked} tone="warning" />
                  )
                ) : null}

                {usable && service.modes.includes('host-browser') ? (
                  <ActionButton
                    label={copy.artifacts.openOnHost}
                    icon={ExternalLink}
                    variant="secondary"
                    compact
                    disabled={!ready}
                    onPress={() => requestService(service, 'host-browser')}
                    testID={`service-host-${service.id}`}
                  />
                ) : null}
              </View>
            );
          })
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: spacing.md,
  },
  section: {
    gap: spacing.sm,
  },
  sectionLabel: {
    fontSize: typeScale.caption,
    lineHeight: 18,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  card: {
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    gap: spacing.sm,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  cardTitleCopy: {
    flex: 1,
    minWidth: 0,
  },
  cardTitle: {
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
    fontWeight: '700',
  },
  cardMeta: {
    marginTop: 2,
    fontSize: typeScale.caption,
    lineHeight: 17,
  },
  mediaFrame: {
    borderWidth: layout.hairline,
    borderRadius: radius.control,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
  },
  mediaMeta: {
    fontSize: typeScale.caption,
    lineHeight: 17,
    fontWeight: '600',
  },
  failurePlaceholder: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.control,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  failureText: {
    fontSize: typeScale.label,
    lineHeight: 19,
    fontWeight: '600',
    textAlign: 'center',
  },
  documentPreview: {
    maxHeight: 220,
    borderWidth: layout.hairline,
    borderRadius: radius.control,
    overflow: 'hidden',
  },
  documentScroll: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  documentText: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: typeScale.mono,
    lineHeight: 19,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  emptyServices: {
    fontSize: typeScale.bodySmall,
    lineHeight: 21,
  },
});
