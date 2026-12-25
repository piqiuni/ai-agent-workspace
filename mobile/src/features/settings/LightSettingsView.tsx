import type { ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { RefreshCw, RotateCcw, ShieldAlert, SlidersHorizontal } from 'lucide-react-native';
import {
  ActionButton,
  InlineNotice,
  ScreenContainer,
  ScreenHeader,
  SectionHeader,
  StateView,
} from '../../components/common';
import type { ThemePreference } from '../../domain/types';
import { useAppShell } from '../../state/AppShellContext';
import { layout, minimumTouchTarget, radius, spacing, typeScale } from '../../theme/tokens';
import type {
  MobileLanguagePreference,
  MobilePreferencePatch,
  MobileRoutePreference,
  MobileSettingsErrorCode,
  MobileSettingsState,
  MobileSettingsUpdateResult,
} from './types';

export interface SettingsGatewayOption {
  readonly id: string;
  readonly label: string;
}

function errorText(
  code: MobileSettingsErrorCode | null,
  copy: ReturnType<typeof useAppShell>['copy'],
): string | null {
  if (code === null) return null;
  if (code === 'secret_write_forbidden') return copy.settings.errorSecret;
  if (code === 'path_write_forbidden') return copy.settings.errorPath;
  if (code === 'connection_details_desktop_only') return copy.settings.errorConnectionDetails;
  if (code === 'desktop_only_setting') return copy.settings.errorDesktopOnly;
  if (code === 'invalid_gateway_id') return copy.settings.errorGateway;
  if (code === 'preferences_invalid') return copy.settings.errorStored;
  if (code === 'preferences_unavailable') return copy.settings.errorUnavailable;
  if (code === 'preferences_persist_failed') return copy.settings.errorSave;
  if (code === 'preferences_save_in_progress') return copy.settings.saving;
  return copy.settings.errorInvalid;
}

function ChoiceRow<T extends string | null>({
  options,
  value,
  disabled,
  groupLabel,
  onChange,
}: {
  readonly options: ReadonlyArray<{ readonly id: T; readonly label: string }>;
  readonly value: T;
  readonly disabled: boolean;
  readonly groupLabel: string;
  readonly onChange: (value: T) => void;
}) {
  const { palette } = useAppShell();
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={groupLabel}
      style={styles.choiceRow}
    >
      {options.map((option) => {
        const selected = option.id === value;
        return (
          <Pressable
            key={option.id ?? 'automatic'}
            accessibilityRole="radio"
            accessibilityLabel={option.label}
            accessibilityState={{ checked: selected, disabled }}
            disabled={disabled}
            onPress={() => onChange(option.id)}
            style={[
              styles.choice,
              {
                borderColor: selected ? palette.accent : palette.border,
                backgroundColor: selected ? palette.accentSoft : palette.surface,
                opacity: disabled ? 0.52 : 1,
              },
            ]}
          >
            <Text
              style={[
                styles.choiceLabel,
                { color: selected ? palette.accentText : palette.textSecondary },
              ]}
              maxFontSizeMultiplier={1.7}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function LightSettingsView({
  state,
  gateways = [],
  onUpdate,
  onReset,
  onReload,
  backAction,
}: {
  readonly state: MobileSettingsState;
  readonly gateways?: readonly SettingsGatewayOption[];
  readonly onUpdate: (
    patch: MobilePreferencePatch,
  ) => MobileSettingsUpdateResult | Promise<MobileSettingsUpdateResult>;
  readonly onReset: () =>
    | MobileSettingsUpdateResult
    | Promise<MobileSettingsUpdateResult>;
  readonly onReload?: () => void | Promise<void>;
  readonly backAction?: {
    readonly label: string;
    readonly onPress: () => void;
  };
}) {
  const { palette, copy } = useAppShell();
  const ready = state.phase === 'ready';
  const disabled = !ready || state.saving;
  const preferences = state.preferences;
  const themes: ReadonlyArray<{ readonly id: ThemePreference; readonly label: string }> = [
    { id: 'system', label: copy.settings.themeSystem },
    { id: 'dark', label: copy.settings.themeDark },
    { id: 'light', label: copy.settings.themeLight },
  ];
  const languages: ReadonlyArray<{
    readonly id: MobileLanguagePreference;
    readonly label: string;
  }> = [
    { id: 'system', label: copy.settings.languageSystem },
    { id: 'zh', label: copy.settings.languageChinese },
    { id: 'en', label: copy.settings.languageEnglish },
  ];
  const routes: ReadonlyArray<{
    readonly id: MobileRoutePreference;
    readonly label: string;
  }> = [
    { id: 'auto', label: copy.settings.routeAuto },
    { id: 'relay', label: copy.settings.routeRelay },
    { id: 'ssh', label: copy.settings.routeSsh },
  ];
  const gatewayOptions: ReadonlyArray<{ readonly id: string | null; readonly label: string }> = [
    { id: null, label: copy.settings.gatewayAutomatic },
    ...gateways.map((gateway) => ({ id: gateway.id, label: gateway.label })),
  ];
  const error = errorText(state.errorCode, copy);

  let body: ReactNode;
  if (state.phase === 'idle' || state.phase === 'loading') {
    body = (
      <StateView
        kind="loading"
        title={copy.settings.loadingTitle}
        body={copy.settings.loadingBody}
      />
    );
  } else if (state.phase === 'error') {
    body = (
      <StateView
        kind="error"
        title={copy.settings.errorTitle}
        body={copy.settings.errorBody}
        action={
          onReload ? (
            <ActionButton
              label={copy.settings.retry}
              icon={RefreshCw}
              onPress={() => void onReload()}
              testID="retry-settings"
            />
          ) : undefined
        }
      />
    );
  } else {
    body = (
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.content}>
        {error ? (
          <View style={styles.inlineNotice}>
            <InlineNotice
              text={error}
              tone={
                state.errorCode === 'preferences_persist_failed' ||
                state.errorCode === 'preferences_invalid'
                  ? 'warning'
                  : 'danger'
              }
            />
          </View>
        ) : null}
        {state.saving ? (
          <View style={styles.inlineNotice}>
            <InlineNotice text={copy.settings.saving} tone="info" />
          </View>
        ) : null}

        <SectionHeader title={copy.settings.appearance} />
        <Text style={[styles.fieldLabel, { color: palette.textSecondary }]}>
          {copy.settings.theme}
        </Text>
        <ChoiceRow
          options={themes}
          value={preferences.theme}
          disabled={disabled}
          groupLabel={copy.settings.theme}
          onChange={(theme) => void onUpdate({ theme })}
        />
        <Text style={[styles.fieldLabel, { color: palette.textSecondary }]}>
          {copy.settings.language}
        </Text>
        <ChoiceRow
          options={languages}
          value={preferences.language}
          disabled={disabled}
          groupLabel={copy.settings.language}
          onChange={(language) => void onUpdate({ language })}
        />

        <SectionHeader title={copy.settings.connection} detail={copy.settings.connectionDetail} />
        <Text style={[styles.fieldLabel, { color: palette.textSecondary }]}>
          {copy.settings.preferredRoute}
        </Text>
        <ChoiceRow
          options={routes}
          value={preferences.connection.preferredRoute}
          disabled={disabled}
          groupLabel={copy.settings.preferredRoute}
          onChange={(preferredRoute) =>
            void onUpdate({ connection: { preferredRoute } })
          }
        />
        <Text style={[styles.fieldLabel, { color: palette.textSecondary }]}>
          {copy.settings.selectedGateway}
        </Text>
        {gateways.length > 0 ? (
          <ChoiceRow
            options={gatewayOptions}
            value={preferences.connection.gatewayId}
            disabled={disabled}
            groupLabel={copy.settings.selectedGateway}
            onChange={(gatewayId) =>
              void onUpdate({ connection: { gatewayId } })
            }
          />
        ) : (
          <Text style={[styles.help, { color: palette.muted }]}>
            {copy.settings.noPairedGateways}
          </Text>
        )}

        <SectionHeader title={copy.settings.notifications} />
        <Pressable
          accessibilityRole="switch"
          accessibilityLabel={copy.settings.hideNotificationPreviews}
          accessibilityState={{
            checked: preferences.hideNotificationPreviews,
            disabled,
          }}
          disabled={disabled}
          onPress={() =>
            void onUpdate({
              hideNotificationPreviews: !preferences.hideNotificationPreviews,
            })
          }
          style={[
            styles.toggleCard,
            {
              borderColor: palette.border,
              backgroundColor: palette.surface,
              opacity: disabled ? 0.52 : 1,
            },
          ]}
          testID="toggle-hide-notification-previews"
        >
          <View style={styles.flexCopy}>
            <Text style={[styles.boundaryTitle, { color: palette.text }]}>
              {copy.settings.hideNotificationPreviews}
            </Text>
            <Text
              style={[styles.boundaryBody, { color: palette.muted }]}
              maxFontSizeMultiplier={1.8}
            >
              {copy.settings.hideNotificationPreviewsDetail}
            </Text>
          </View>
          <Switch
            value={preferences.hideNotificationPreviews}
            disabled={disabled}
            onValueChange={(hideNotificationPreviews) =>
              void onUpdate({ hideNotificationPreviews })
            }
            accessibilityLabel={copy.settings.hideNotificationPreviews}
          />
        </Pressable>

        <SectionHeader title={copy.settings.desktopBoundaryTitle} />
        <View
          style={[
            styles.boundary,
            { borderColor: palette.border, backgroundColor: palette.surface },
          ]}
        >
          <View style={[styles.boundaryIcon, { backgroundColor: palette.warningSoft }]}>
            <ShieldAlert color={palette.warning} size={20} strokeWidth={2} />
          </View>
          <View style={styles.flexCopy}>
            <Text style={[styles.boundaryTitle, { color: palette.text }]}>
              {copy.settings.windowsOnly}
            </Text>
            <Text
              style={[styles.boundaryBody, { color: palette.muted }]}
              maxFontSizeMultiplier={1.8}
            >
              {copy.settings.desktopBoundaryBody}
            </Text>
          </View>
        </View>

        <View style={styles.resetRow}>
          <ActionButton
            label={copy.settings.reset}
            icon={RotateCcw}
            variant="secondary"
            compact
            disabled={disabled}
            onPress={() => void onReset()}
            testID="reset-mobile-preferences"
          />
        </View>
        <Text style={[styles.help, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
          {copy.settings.localOnly}
        </Text>
      </ScrollView>
    );
  }

  return (
    <ScreenContainer>
      <ScreenHeader
        title={copy.settings.title}
        subtitle={copy.settings.subtitle}
        backAction={backAction}
      />
      {body}
      <View style={styles.footer}>
        <SlidersHorizontal color={palette.faint} size={15} />
        <Text style={[styles.help, styles.footerText, { color: palette.faint }]}>
          {copy.settings.boundaryFooter}
        </Text>
      </View>
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingBottom: spacing.xxxl,
  },
  inlineNotice: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm,
  },
  fieldLabel: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.xs,
    paddingBottom: spacing.xs,
    fontSize: typeScale.label,
    lineHeight: 19,
    fontWeight: '600',
  },
  choiceRow: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  choice: {
    minHeight: minimumTouchTarget,
    minWidth: 72,
    paddingHorizontal: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.control,
    alignItems: 'center',
    justifyContent: 'center',
  },
  choiceLabel: {
    fontSize: typeScale.label,
    lineHeight: 19,
    fontWeight: '600',
    textAlign: 'center',
  },
  help: {
    paddingHorizontal: spacing.lg,
    fontSize: 12,
    lineHeight: 18,
  },
  boundary: {
    marginHorizontal: spacing.lg,
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.md,
  },
  toggleCard: {
    marginHorizontal: spacing.lg,
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: minimumTouchTarget,
  },
  boundaryIcon: {
    width: 36,
    height: 36,
    borderRadius: radius.card,
    alignItems: 'center',
    justifyContent: 'center',
  },
  flexCopy: {
    flex: 1,
    minWidth: 0,
  },
  boundaryTitle: {
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
    fontWeight: '700',
  },
  boundaryBody: {
    marginTop: 4,
    fontSize: 12,
    lineHeight: 18,
  },
  resetRow: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    paddingBottom: spacing.sm,
    flexDirection: 'row',
  },
  footer: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  footerText: {
    flex: 1,
    paddingHorizontal: 0,
  },
});
