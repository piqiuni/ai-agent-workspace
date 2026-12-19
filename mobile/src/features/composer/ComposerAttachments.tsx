import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { FileText, Image, Share2, Trash2, X } from 'lucide-react-native';
import { IconButton } from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, radius, spacing, typeScale } from '../../theme/tokens';
import { formatAttachmentLimits, formatComposerBytes } from './composerMessages';
import type { ComposerAttachment, ComposerSnapshot } from './types';

export function ComposerAttachmentStrip({
  attachments,
  locked,
  onRemove,
  onShare,
}: {
  readonly attachments: readonly ComposerAttachment[];
  readonly locked: boolean;
  readonly onRemove: (uploadId: string) => void;
  readonly onShare: (uploadId: string) => void;
}) {
  const { palette, copy } = useAppShell();
  if (attachments.length === 0) return null;

  return (
    <View style={styles.strip} testID="composer-attachment-strip">
      {attachments.map((attachment) => {
        const failed = attachment.uploadState === 'failed';
        const uploading = attachment.uploadState === 'uploading';
        const statusText = uploading
          ? copy.sessionComposer.attachmentUploading
          : failed
            ? copy.sessionComposer.attachmentFailed
            : formatComposerBytes(attachment.sizeBytes);
        const accessibleName = attachment.name || copy.sessionComposer.emptyFileLabel;
        return (
          <View
            key={attachment.uploadId}
            style={[
              styles.chip,
              {
                backgroundColor: failed ? palette.dangerSoft : palette.surface,
                borderColor: failed ? palette.danger : palette.border,
              },
            ]}
          >
            {uploading ? (
              <ActivityIndicator
                size="small"
                color={palette.accentText}
                accessibilityLabel={copy.sessionComposer.attachmentUploading}
              />
            ) : attachment.kind === 'image' ? (
              <Image color={failed ? palette.danger : palette.accentText} size={17} strokeWidth={2} />
            ) : (
              <FileText color={failed ? palette.danger : palette.accentText} size={17} strokeWidth={2} />
            )}
            <View style={styles.chipCopy}>
              <Text
                style={[styles.chipName, { color: palette.text }]}
                maxFontSizeMultiplier={1.8}
                numberOfLines={1}
                ellipsizeMode="middle"
              >
                {accessibleName}
              </Text>
              <Text
                style={[styles.chipMeta, { color: failed ? palette.danger : palette.muted }]}
                maxFontSizeMultiplier={1.8}
              >
                {statusText}
              </Text>
            </View>
            <IconButton
              icon={Share2}
              label={copy.sessionComposer.shareAttachment.split('{name}').join(accessibleName)}
              variant="plain"
              disabled={locked || uploading || failed || !attachment.attachmentId}
              onPress={() => onShare(attachment.uploadId)}
            />
            <IconButton
              icon={Trash2}
              label={copy.sessionComposer.removeAttachment.split('{name}').join(accessibleName)}
              variant="plain"
              disabled={locked}
              onPress={() => onRemove(attachment.uploadId)}
            />
          </View>
        );
      })}
    </View>
  );
}

export function ComposerAttachmentSheet({
  visible,
  snapshot,
  onPickPhoto,
  onPickFile,
  onPickShared,
  onClose,
}: {
  readonly visible: boolean;
  readonly snapshot: ComposerSnapshot | null;
  readonly onPickPhoto: () => void;
  readonly onPickFile: () => void;
  readonly onPickShared: () => void;
  readonly onClose: () => void;
}) {
  const { palette, copy } = useAppShell();
  const kinds = snapshot?.limits.allowedAttachmentKinds ?? [];
  const hasImage = kinds.includes('image');
  const hasFile = kinds.includes('file');
  const canPick = Boolean(snapshot && snapshot.capabilities.attachments === 'supported');

  const pick = (action: () => void) => {
    onClose();
    action();
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={[styles.modalRoot, { backgroundColor: palette.scrim }]} testID="composer-attachment-sheet">
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          accessibilityLabel={copy.common.close}
        />
        <SafeAreaView
          edges={['bottom']}
          style={[
            styles.sheet,
            { backgroundColor: palette.surfaceRaised, borderColor: palette.borderStrong },
          ]}
        >
          <View style={styles.sheetHeader}>
            <Text
              accessibilityRole="header"
              style={[styles.sheetTitle, { color: palette.text }]}
              maxFontSizeMultiplier={1.8}
            >
              {copy.sessionComposer.attachmentSheetTitle}
            </Text>
            <IconButton
              icon={X}
              label={copy.common.close}
              variant="plain"
              onPress={onClose}
            />
          </View>
          <View style={styles.sheetBody}>
            {canPick && hasImage ? (
              <AttachmentOption
                icon={Image}
                label={copy.sessionComposer.attachPhoto}
                onPress={() => pick(onPickPhoto)}
                testID="pick-photo-attachment"
              />
            ) : null}
            {canPick && hasFile ? (
              <AttachmentOption
                icon={FileText}
                label={copy.sessionComposer.attachFile}
                onPress={() => pick(onPickFile)}
                testID="pick-file-attachment"
              />
            ) : null}
            {canPick ? (
              <AttachmentOption
                icon={Share2}
                label={copy.sessionComposer.attachShared}
                onPress={() => pick(onPickShared)}
                testID="pick-shared-attachment"
              />
            ) : (
              <Text
                style={[styles.sheetNote, { color: palette.muted }]}
                maxFontSizeMultiplier={1.8}
              >
                {copy.sessionComposer.attachmentsUnsupported}
              </Text>
            )}
            {snapshot ? (
              <Text
                style={[styles.sheetNote, { color: palette.muted }]}
                maxFontSizeMultiplier={1.8}
              >
                {formatAttachmentLimits(copy, snapshot.limits)}
              </Text>
            ) : null}
          </View>
        </SafeAreaView>
      </View>
    </Modal>
  );
}

function AttachmentOption({
  icon: Icon,
  label,
  onPress,
  testID,
}: {
  readonly icon: typeof Image;
  readonly label: string;
  readonly onPress: () => void;
  readonly testID: string;
}) {
  const { palette } = useAppShell();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => [
        styles.sheetOption,
        {
          backgroundColor: pressed ? palette.surfacePressed : palette.surface,
          borderColor: palette.border,
        },
      ]}
    >
      <Icon color={palette.accentText} size={20} strokeWidth={2} />
      <Text style={[styles.sheetOptionLabel, { color: palette.text }]} maxFontSizeMultiplier={1.8}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  strip: {
    paddingHorizontal: spacing.sm,
    paddingBottom: spacing.xs,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  chip: {
    maxWidth: '100%',
    minHeight: 48,
    paddingLeft: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  chipCopy: {
    minWidth: 0,
    maxWidth: 170,
    flexShrink: 1,
    gap: 1,
  },
  chipName: {
    fontSize: typeScale.label,
    lineHeight: 18,
    fontWeight: '700',
  },
  chipMeta: {
    fontSize: 11,
    lineHeight: 15,
  },
  modalRoot: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheet: {
    paddingTop: spacing.sm,
    borderTopLeftRadius: radius.sheet,
    borderTopRightRadius: radius.sheet,
    borderWidth: layout.hairline,
  },
  sheetHeader: {
    minHeight: 54,
    paddingHorizontal: spacing.lg,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sheetTitle: {
    fontSize: typeScale.title,
    lineHeight: 26,
    fontWeight: '700',
    flex: 1,
    minWidth: 0,
  },
  sheetBody: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xl,
    gap: spacing.sm,
  },
  sheetOption: {
    minHeight: 56,
    paddingHorizontal: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  sheetOptionLabel: {
    flex: 1,
    minWidth: 0,
    fontSize: typeScale.bodySmall,
    lineHeight: 21,
    fontWeight: '600',
  },
  sheetNote: {
    marginTop: spacing.xs,
    fontSize: typeScale.caption,
    lineHeight: 18,
  },
});
