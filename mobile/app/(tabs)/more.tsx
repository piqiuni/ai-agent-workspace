import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import {
  Activity,
  BarChart3,
  Bot,
  BookOpenText,
  Braces,
  ChevronRight,
  HardDrive,
  Palette,
  Server,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react-native';
import {
  ActionButton,
  InlineNotice,
  ScreenContainer,
  ScreenHeader,
  SectionHeader,
} from '../../src/components/common';
import { scenarioDescriptors } from '../../src/domain/scenarios';
import { ConnectionSummaryCard } from '../../src/features/connect/ConnectionSummaryCard';
import { useGatewaySource } from '../../src/features/connect';
import { useOfflineData } from '../../src/features/drafts/OfflineDataProvider';
import type { ThemePreference } from '../../src/domain/types';
import { useAppShell } from '../../src/state/AppShellContext';
import { layout, radius, spacing, touchTarget, typeScale } from '../../src/theme/tokens';

export default function MoreScreen() {
  const router = useRouter();
  const {
    palette,
    copy,
    scenarioId,
    setScenarioId,
    demoPreviewAvailable,
    demoPreviewEnabled,
    setDemoPreviewEnabled,
    themePreference,
    setThemePreference,
  } = useAppShell();
  const gatewaySource = useGatewaySource();
  const {
    busy: offlineBusy,
    clearOfflineData,
    draftCount,
    errorCode: offlineError,
    manualRecoveryCount,
  } = useOfflineData();
  const offlineDetail = copy.more.offlineDataDetail
    .replace('{drafts}', String(draftCount))
    .replace('{unknown}', String(manualRecoveryCount));
  const requestClearOfflineData = () => {
    if (offlineBusy) return;
    Alert.alert(copy.more.clearOfflineTitle, copy.more.clearOfflineBody, [
      { text: copy.common.cancel, style: 'cancel' },
      {
        text: copy.more.clearOfflineData,
        style: 'destructive',
        onPress: () => {
          void clearOfflineData()
            .then(() =>
              Alert.alert(
                copy.more.offlineDataClearedTitle,
                copy.more.offlineDataClearedBody,
              ),
            )
            .catch(() =>
              Alert.alert(
                copy.more.offlineDataFailedTitle,
                copy.more.offlineDataFailed,
              ),
            );
        },
      },
    ]);
  };
  const themes: Array<{ id: ThemePreference; label: string }> = [
    { id: 'system', label: copy.more.system },
    { id: 'dark', label: copy.more.dark },
    { id: 'light', label: copy.more.light },
  ];
  const canChooseDemo =
    demoPreviewAvailable &&
    (gatewaySource.mode === 'demo' ||
      (gatewaySource.mode === 'real-not-ready' &&
        gatewaySource.reason === 'no-gateway' &&
        gatewaySource.gateway === null));
  return (
    <ScreenContainer>
      <ScreenHeader title={copy.more.title} subtitle={copy.more.subtitle} />
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <SectionHeader title={copy.more.appearance} />
        <ChoiceRow
          options={themes}
          value={themePreference}
          onChange={setThemePreference}
          groupLabel={copy.more.appearance}
        />

        {canChooseDemo ? (
          <>
            <SectionHeader title={copy.more.dataMode} />
            <ChoiceRow
              options={[
                { id: 'real', label: copy.more.realMode },
                { id: 'demo', label: copy.more.demoMode },
              ]}
              value={demoPreviewEnabled ? 'demo' : 'real'}
              onChange={(value) => setDemoPreviewEnabled(value === 'demo')}
              groupLabel={copy.more.dataMode}
            />
            {demoPreviewEnabled ? (
              <>
                <SectionHeader
                  title={copy.more.previewState}
                  detail={
                    scenarioDescriptors.find((entry) => entry.id === scenarioId)?.description
                  }
                />
                <ChoiceRow
                  options={scenarioDescriptors.map((entry) => ({
                    id: entry.id,
                    label: entry.label,
                  }))}
                  value={scenarioId}
                  onChange={setScenarioId}
                  groupLabel={copy.more.previewState}
                />
              </>
            ) : null}
          </>
        ) : null}

        <SectionHeader title={copy.more.connection} />
        <View style={styles.connectionCard}>
          <ConnectionSummaryCard onPress={() => router.push('/connect')} />
        </View>

        <SectionHeader title={copy.more.offlineData} detail={offlineDetail} />
        <View
          style={[
            styles.infoList,
            { borderColor: palette.border, backgroundColor: palette.surface },
          ]}
        >
          <InfoRow
            icon={HardDrive}
            title={copy.more.offlineData}
            detail={copy.more.offlineStorageMemoryOnly}
            last
          />
        </View>
        <View style={styles.offlineActions}>
          <ActionButton
            label={copy.more.clearOfflineData}
            icon={Trash2}
            variant="secondary"
            compact
            disabled={offlineBusy}
            onPress={requestClearOfflineData}
            testID="clear-offline-data"
          />
        </View>
        {manualRecoveryCount > 0 ? (
          <View style={styles.offlineNotice}>
            <InlineNotice text={copy.more.manualRecoveryHint} tone="warning" />
          </View>
        ) : null}
        {offlineError ? (
          <View style={styles.offlineNotice}>
            <InlineNotice text={copy.more.offlineDataFailed} tone="danger" />
          </View>
        ) : null}

        <SectionHeader title={copy.models.title} />
        <View style={[styles.infoList, { borderColor: palette.border, backgroundColor: palette.surface }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${copy.models.title}. ${copy.models.subtitle}`}
            onPress={() => router.push('/assistant')}
            style={({ pressed }) => [
              styles.infoRow,
              { backgroundColor: pressed ? palette.surfacePressed : 'transparent' },
            ]}
            testID="open-direct-assistant"
          >
            <View style={[styles.infoIcon, { backgroundColor: palette.accentSoft }]}>
              <Bot color={palette.accentText} size={18} strokeWidth={1.9} />
            </View>
            <View style={styles.infoCopy}>
              <Text style={[styles.infoTitle, { color: palette.text }]} maxFontSizeMultiplier={1.7}>
                {copy.models.title}
              </Text>
              <Text style={[styles.infoDetail, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
                {copy.models.subtitle}
              </Text>
            </View>
          </Pressable>
        </View>

        <SectionHeader title={copy.more.subtitle} />
        <View style={[styles.infoList, { borderColor: palette.border, backgroundColor: palette.surface }]}>
          <InfoRow
            icon={BarChart3}
            title={copy.more.usage}
            detail={copy.usage.subtitle}
            onPress={() => router.push('/usage')}
            testID="open-usage"
          />
          <InfoRow
            icon={BookOpenText}
            title={copy.more.templates}
            detail={copy.templates.subtitle}
            onPress={() => router.push('/templates')}
            testID="open-templates"
          />
          <InfoRow
            icon={SlidersHorizontal}
            title={copy.settings.title}
            detail={copy.settings.subtitle}
            onPress={() => router.push('/settings')}
            testID="open-settings"
          />
          <InfoRow
            icon={Braces}
            title={copy.more.services}
            detail={copy.services.subtitle}
            onPress={() => router.push('/services')}
            testID="open-services"
          />
          <InfoRow
            icon={Activity}
            title={copy.more.diagnostics}
            detail={copy.diagnostics.subtitle}
            onPress={() => router.push('/diagnostics')}
            testID="open-diagnostics"
            last
          />
        </View>

        <View style={styles.footer}>
          <Palette color={palette.faint} size={15} strokeWidth={2} />
          <Text style={[styles.footerText, { color: palette.faint }]} maxFontSizeMultiplier={1.7}>
            Sovrel Mobile · native shell preview
          </Text>
        </View>
      </ScrollView>
    </ScreenContainer>
  );
}

function ChoiceRow<T extends string>({
  options,
  value,
  onChange,
  groupLabel,
}: {
  options: ReadonlyArray<{ id: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
  groupLabel: string;
}) {
  const { palette } = useAppShell();
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={groupLabel} style={styles.choiceRow}>
      {options.map((option) => {
        const selected = option.id === value;
        return (
          <Pressable
            key={option.id}
            accessibilityRole="radio"
            accessibilityState={{ checked: selected }}
            accessibilityLabel={option.label}
            onPress={() => onChange(option.id)}
            style={({ pressed }) => [
              styles.choice,
              {
                backgroundColor: selected
                  ? palette.accentSoft
                  : pressed
                    ? palette.surfacePressed
                    : palette.surface,
                borderColor: selected ? palette.accent : palette.border,
              },
            ]}
          >
            <Text
              style={[styles.choiceLabel, { color: selected ? palette.accentText : palette.textSecondary }]}
              maxFontSizeMultiplier={1.6}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function InfoRow({
  icon: Icon,
  title,
  detail,
  last = false,
  onPress,
  testID,
  unavailable = false,
}: {
  icon: typeof Server;
  title: string;
  detail: string;
  last?: boolean;
  onPress?: () => void;
  testID?: string;
  unavailable?: boolean;
}) {
  const { palette } = useAppShell();
  const content = (
    <>
      <View
        style={[
          styles.infoIcon,
          { backgroundColor: onPress ? palette.accentSoft : palette.canvasMuted },
        ]}
      >
        <Icon
          color={onPress ? palette.accentText : palette.muted}
          size={18}
          strokeWidth={1.9}
        />
      </View>
      <View style={styles.infoCopy}>
        <Text style={[styles.infoTitle, { color: palette.text }]} maxFontSizeMultiplier={1.7}>
          {title}
        </Text>
        <Text style={[styles.infoDetail, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
          {detail}
        </Text>
      </View>
      {onPress ? (
        <ChevronRight color={palette.faint} size={18} strokeWidth={2} />
      ) : null}
    </>
  );
  if (!onPress) {
    return (
      <View
        accessible={unavailable}
        accessibilityLabel={unavailable ? `${title}. ${detail}` : undefined}
        accessibilityState={unavailable ? { disabled: true } : undefined}
        style={[
          styles.infoRow,
          !last && { borderBottomColor: palette.border, borderBottomWidth: layout.hairline },
        ]}
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${detail}`}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => [
        styles.infoRow,
        !last && { borderBottomColor: palette.border, borderBottomWidth: layout.hairline },
        { backgroundColor: pressed ? palette.surfacePressed : 'transparent' },
      ]}
    >
      {content}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingBottom: spacing.xxxl,
  },
  choiceRow: {
    paddingHorizontal: spacing.lg,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  choice: {
    minHeight: 44,
    minWidth: 64,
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
  },
  infoList: {
    marginHorizontal: spacing.lg,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    overflow: 'hidden',
  },
  connectionCard: {
    marginHorizontal: spacing.lg,
  },
  offlineActions: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    alignItems: 'flex-start',
  },
  offlineNotice: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
  },
  infoRow: {
    minHeight: 63,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  infoIcon: {
    width: 36,
    height: 36,
    borderRadius: radius.card,
    alignItems: 'center',
    justifyContent: 'center',
  },
  infoCopy: {
    flex: 1,
    minWidth: 0,
  },
  infoTitle: {
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
    fontWeight: '600',
  },
  infoDetail: {
    marginTop: 2,
    fontSize: 11,
    lineHeight: 16,
  },
  footer: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.xxl,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  footerText: {
    fontSize: 11,
    lineHeight: 16,
  },
});
