import type { ReactNode } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Check, ChevronRight, X } from 'lucide-react-native';
import { IconButton, ProviderBadge } from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, radius, spacing, typeScale } from '../../theme/tokens';
import type { ComposerModelOption, ComposerPermissionOption, ComposerSnapshot } from './types';

export function ComposerOptionsSheet({
  visible,
  snapshot,
  selectedModelId,
  selectedPermissionId,
  disabled,
  onSelectModel,
  onSelectPermission,
  onClose,
}: {
  readonly visible: boolean;
  readonly snapshot: ComposerSnapshot | null;
  readonly selectedModelId: string | null;
  readonly selectedPermissionId: string | null;
  readonly disabled: boolean;
  readonly onSelectModel: (modelId: string) => void;
  readonly onSelectPermission: (permissionId: string) => void;
  readonly onClose: () => void;
}) {
  const { palette, copy } = useAppShell();
  const modelSelectionSupported =
    snapshot?.capabilities.modelSelection === 'supported' && snapshot.models.length > 0;
  const permissionSelectionSupported =
    snapshot?.capabilities.permissionSelection === 'supported' && snapshot.permissions.length > 0;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={[styles.modalRoot, { backgroundColor: palette.scrim }]} testID="composer-options-sheet">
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
          <View style={styles.header}>
            <Text
              accessibilityRole="header"
              style={[styles.title, { color: palette.text }]}
              maxFontSizeMultiplier={1.8}
            >
              {copy.sessionComposer.optionsTitle}
            </Text>
            <IconButton
              icon={X}
              label={copy.common.close}
              variant="plain"
              onPress={onClose}
            />
          </View>
          <ScrollView
            contentContainerStyle={styles.content}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
          >
            {snapshot ? (
              <>
                <OptionSection title={copy.sessionComposer.provider}>
                  <View
                    style={[
                      styles.staticRow,
                      { backgroundColor: palette.surface, borderColor: palette.border },
                    ]}
                  >
                    <ProviderBadge provider={snapshot.provider} label={snapshot.providerLabel} />
                    <Text
                      style={[styles.detail, { color: palette.muted }]}
                      maxFontSizeMultiplier={1.8}
                    >
                      {copy.sessionComposer.fixedByGateway}
                    </Text>
                  </View>
                </OptionSection>

                <OptionSection title={copy.sessionComposer.model}>
                  {modelSelectionSupported ? (
                    snapshot.models.map((model) => (
                      <ModelRow
                        key={model.id}
                        model={model}
                        selected={selectedModelId === model.id}
                        disabled={disabled || !model.available}
                        onPress={() => onSelectModel(model.id)}
                      />
                    ))
                  ) : (
                    <UnavailableRow
                      value={snapshot.modelLabel}
                      note={
                        snapshot.capabilities.modelSelection === 'unknown'
                          ? copy.sessionComposer.capabilityUnknown
                          : copy.sessionComposer.modelSelectionUnavailable
                      }
                    />
                  )}
                </OptionSection>

                <OptionSection title={copy.sessionComposer.permission}>
                  {permissionSelectionSupported ? (
                    snapshot.permissions.map((permission) => (
                      <PermissionRow
                        key={permission.id}
                        permission={permission}
                        selected={selectedPermissionId === permission.id}
                        disabled={disabled}
                        onPress={() => onSelectPermission(permission.id)}
                      />
                    ))
                  ) : (
                    <UnavailableRow
                      value={snapshot.permissionLabel}
                      note={
                        snapshot.capabilities.permissionSelection === 'unknown'
                          ? copy.sessionComposer.capabilityUnknown
                          : copy.sessionComposer.permissionSelectionUnavailable
                      }
                    />
                  )}
                </OptionSection>
              </>
            ) : null}
          </ScrollView>
        </SafeAreaView>
      </View>
    </Modal>
  );
}

function OptionSection({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  const { palette } = useAppShell();
  return (
    <View style={styles.section}>
      <Text
        style={[styles.sectionTitle, { color: palette.muted }]}
        maxFontSizeMultiplier={1.7}
      >
        {title}
      </Text>
      <View style={styles.rows}>{children}</View>
    </View>
  );
}

function ModelRow({
  model,
  selected,
  disabled,
  onPress,
}: {
  readonly model: ComposerModelOption;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const { palette, copy } = useAppShell();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: selected, disabled }}
      accessibilityLabel={model.available ? model.label : `${model.label}, ${copy.sessionComposer.unavailable}`}
      disabled={disabled}
      onPress={onPress}
      testID={`composer-model-${model.id}`}
      style={({ pressed }) => [
        styles.option,
        {
          backgroundColor: selected
            ? palette.accentSoft
            : pressed
              ? palette.surfacePressed
              : palette.surface,
          borderColor: selected ? palette.accent : palette.border,
          opacity: disabled ? 0.52 : 1,
        },
      ]}
    >
      <View style={styles.optionCopy}>
        <Text
          style={[styles.optionLabel, { color: selected ? palette.accentText : palette.text }]}
          maxFontSizeMultiplier={1.8}
        >
          {model.label}
        </Text>
        {!model.available ? (
          <Text style={[styles.detail, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
            {copy.sessionComposer.unavailable}
          </Text>
        ) : null}
      </View>
      {selected ? (
        <Check color={palette.accentText} size={20} strokeWidth={2.2} />
      ) : (
        <ChevronRight color={palette.faint} size={18} strokeWidth={1.9} />
      )}
    </Pressable>
  );
}

function PermissionRow({
  permission,
  selected,
  disabled,
  onPress,
}: {
  readonly permission: ComposerPermissionOption;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const { palette } = useAppShell();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: selected, disabled }}
      accessibilityLabel={permission.detail ? `${permission.label}. ${permission.detail}` : permission.label}
      disabled={disabled}
      onPress={onPress}
      testID={`composer-permission-${permission.id}`}
      style={({ pressed }) => [
        styles.option,
        {
          backgroundColor: selected
            ? palette.accentSoft
            : pressed
              ? palette.surfacePressed
              : palette.surface,
          borderColor: selected ? palette.accent : palette.border,
          opacity: disabled ? 0.52 : 1,
        },
      ]}
    >
      <View style={styles.optionCopy}>
        <Text
          style={[styles.optionLabel, { color: selected ? palette.accentText : palette.text }]}
          maxFontSizeMultiplier={1.8}
        >
          {permission.label}
        </Text>
        {permission.detail ? (
          <Text style={[styles.detail, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
            {permission.detail}
          </Text>
        ) : null}
      </View>
      {selected ? (
        <Check color={palette.accentText} size={20} strokeWidth={2.2} />
      ) : (
        <ChevronRight color={palette.faint} size={18} strokeWidth={1.9} />
      )}
    </Pressable>
  );
}

function UnavailableRow({ value, note }: { readonly value: string; readonly note: string }) {
  const { palette } = useAppShell();
  return (
    <View
      style={[
        styles.staticRow,
        { backgroundColor: palette.surface, borderColor: palette.border },
      ]}
    >
      <Text style={[styles.optionLabel, { color: palette.text }]} maxFontSizeMultiplier={1.8}>
        {value}
      </Text>
      <Text style={[styles.detail, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
        {note}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  modalRoot: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheet: {
    maxHeight: '82%',
    paddingTop: spacing.sm,
    borderTopLeftRadius: radius.sheet,
    borderTopRightRadius: radius.sheet,
    borderWidth: layout.hairline,
  },
  header: {
    minHeight: 54,
    paddingHorizontal: spacing.lg,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  title: {
    fontSize: typeScale.title,
    lineHeight: 26,
    fontWeight: '700',
    flex: 1,
    minWidth: 0,
  },
  content: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xl,
    gap: spacing.lg,
  },
  section: {
    gap: spacing.sm,
  },
  sectionTitle: {
    fontSize: typeScale.caption,
    lineHeight: 17,
    fontWeight: '700',
  },
  rows: {
    gap: spacing.sm,
  },
  option: {
    minHeight: 52,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  optionCopy: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  optionLabel: {
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
    fontWeight: '700',
  },
  detail: {
    fontSize: typeScale.caption,
    lineHeight: 18,
  },
  staticRow: {
    minHeight: 52,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    gap: spacing.sm,
  },
});
