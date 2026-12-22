import type { ComponentType, ReactNode } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  CircleAlert,
  CircleCheck,
  CloudOff,
  Inbox,
  LoaderCircle,
  ShieldAlert,
  WifiOff,
  X,
} from 'lucide-react-native';
import { useAppShell } from '../state/AppShellContext';
import { layout, radius, spacing, touchTarget, typeScale } from '../theme/tokens';
import type { ProviderId } from '../domain/types';

type LucideComponent = ComponentType<{
  color?: string;
  size?: number;
  strokeWidth?: number;
}>;

export function ScreenContainer({
  children,
  edges = ['top'],
}: {
  children: ReactNode;
  edges?: Array<'top' | 'bottom' | 'left' | 'right'>;
}) {
  const { palette } = useAppShell();
  return (
    <SafeAreaView edges={edges} style={[styles.screen, { backgroundColor: palette.canvas }]}>
      {children}
    </SafeAreaView>
  );
}

export function ScreenHeader({
  title,
  subtitle,
  right,
  backAction,
}: {
  title: string;
  subtitle?: string;
  right?: ReactNode;
  backAction?: {
    label: string;
    onPress: () => void;
  };
}) {
  const { palette } = useAppShell();
  return (
    <View style={styles.header}>
      {backAction ? (
        <IconButton
          icon={X}
          label={backAction.label}
          onPress={backAction.onPress}
          variant="plain"
        />
      ) : null}
      <View style={styles.headerCopy}>
        <Text
          accessibilityRole="header"
          style={[styles.title, { color: palette.text }]}
          maxFontSizeMultiplier={1.8}
        >
          {title}
        </Text>
        {subtitle ? (
          <Text
            style={[styles.subtitle, { color: palette.muted }]}
            maxFontSizeMultiplier={1.8}
          >
            {subtitle}
          </Text>
        ) : null}
      </View>
      {right ? <View style={styles.headerRight}>{right}</View> : null}
    </View>
  );
}

export function IconButton({
  icon: Icon,
  label,
  onPress,
  variant = 'surface',
  disabled = false,
}: {
  icon: LucideComponent;
  label: string;
  onPress: () => void;
  variant?: 'surface' | 'plain' | 'accent';
  disabled?: boolean;
}) {
  const { palette } = useAppShell();
  const background =
    variant === 'accent'
      ? palette.accentStrong
      : variant === 'surface'
        ? palette.surfaceRaised
        : 'transparent';
  const foreground =
    variant === 'accent' ? palette.inverseText : variant === 'surface' ? palette.text : palette.muted;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => [
        styles.iconButton,
        {
          backgroundColor: pressed && variant !== 'plain' ? palette.surfacePressed : background,
          borderColor: variant === 'surface' ? palette.border : 'transparent',
          opacity: disabled ? 0.48 : 1,
        },
      ]}
      testID={`icon-button-${label}`}
    >
      <Icon color={foreground} size={20} strokeWidth={1.9} />
    </Pressable>
  );
}

export function ActionButton({
  label,
  onPress,
  icon: Icon,
  variant = 'primary',
  disabled = false,
  compact = false,
  testID,
}: {
  label: string;
  onPress: () => void;
  icon?: LucideComponent;
  variant?: 'primary' | 'secondary' | 'ghost';
  disabled?: boolean;
  compact?: boolean;
  testID?: string;
}) {
  const { palette } = useAppShell();
  const backgroundColor =
    variant === 'primary'
      ? palette.accentStrong
      : variant === 'secondary'
        ? palette.surfaceRaised
        : 'transparent';
  const borderColor =
    variant === 'secondary' ? palette.border : variant === 'primary' ? palette.accentStrong : 'transparent';
  const foreground =
    variant === 'primary' ? palette.inverseText : variant === 'secondary' ? palette.text : palette.accentText;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.actionButton,
        compact && styles.actionButtonCompact,
        {
          backgroundColor:
            pressed && !disabled
              ? variant === 'primary'
                ? palette.accent
                : palette.surfacePressed
              : backgroundColor,
          borderColor,
          opacity: disabled ? 0.46 : 1,
        },
      ]}
      testID={testID}
    >
      {Icon ? <Icon color={foreground} size={17} strokeWidth={2} /> : null}
      <Text
        style={[styles.actionLabel, { color: foreground }]}
        maxFontSizeMultiplier={1.7}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function StatusPill({
  label,
  tone = 'neutral',
  icon,
}: {
  label: string;
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
  icon?: LucideComponent;
}) {
  const { palette } = useAppShell();
  const toneMap = {
    neutral: { bg: palette.canvasMuted, fg: palette.muted, border: palette.border },
    accent: { bg: palette.accentSoft, fg: palette.accentText, border: palette.accent },
    success: { bg: palette.successSoft, fg: palette.success, border: palette.success },
    warning: { bg: palette.warningSoft, fg: palette.warning, border: palette.warning },
    danger: { bg: palette.dangerSoft, fg: palette.danger, border: palette.danger },
  } as const;
  const toneValue = toneMap[tone];
  const Icon = icon;
  return (
    <View
      style={[
        styles.pill,
        { backgroundColor: toneValue.bg, borderColor: toneValue.border },
      ]}
    >
      {Icon ? <Icon color={toneValue.fg} size={12} strokeWidth={2.1} /> : null}
      <Text
        style={[styles.pillLabel, { color: toneValue.fg }]}
        maxFontSizeMultiplier={1.6}
      >
        {label}
      </Text>
    </View>
  );
}

export function ProviderBadge({
  provider,
  label,
}: {
  provider: ProviderId;
  label: string;
}) {
  const { palette } = useAppShell();
  const map = {
    codex: { bg: palette.infoSoft, fg: palette.info, border: palette.info },
    claude: { bg: palette.warningSoft, fg: palette.warning, border: palette.warning },
    agy: { bg: palette.cyanSoft, fg: palette.cyan, border: palette.cyan },
    direct: { bg: palette.successSoft, fg: palette.success, border: palette.success },
  } as const;
  const tone = map[provider];
  return (
    <View style={[styles.providerBadge, { backgroundColor: tone.bg, borderColor: tone.border }]}>
      <Text style={[styles.providerLabel, { color: tone.fg }]} maxFontSizeMultiplier={1.5}>
        {label}
      </Text>
    </View>
  );
}

export function SectionHeader({
  title,
  detail,
  action,
}: {
  title: string;
  detail?: string;
  action?: ReactNode;
}) {
  const { palette } = useAppShell();
  return (
    <View style={styles.sectionHeader}>
      <View style={styles.sectionCopy}>
        <Text style={[styles.sectionTitle, { color: palette.text }]} maxFontSizeMultiplier={1.8}>
          {title}
        </Text>
        {detail ? (
          <Text style={[styles.sectionDetail, { color: palette.muted }]} maxFontSizeMultiplier={1.7}>
            {detail}
          </Text>
        ) : null}
      </View>
      {action}
    </View>
  );
}

export function StateView({
  kind,
  title,
  body,
  action,
}: {
  kind: 'loading' | 'empty' | 'error' | 'offline';
  title: string;
  body: string;
  action?: ReactNode;
}) {
  const { palette } = useAppShell();
  const Icon =
    kind === 'offline' ? WifiOff : kind === 'error' ? ShieldAlert : kind === 'empty' ? Inbox : LoaderCircle;
  return (
    <View style={[styles.stateView, { borderColor: palette.border }]}>
      {kind === 'loading' ? (
        <ActivityIndicator color={palette.accentText} size="small" accessibilityLabel={title} />
      ) : (
        <Icon color={kind === 'error' ? palette.danger : palette.muted} size={26} strokeWidth={1.8} />
      )}
      <Text style={[styles.stateTitle, { color: palette.text }]} maxFontSizeMultiplier={1.7}>
        {title}
      </Text>
      <Text style={[styles.stateBody, { color: palette.muted }]} maxFontSizeMultiplier={1.8}>
        {body}
      </Text>
      {action}
    </View>
  );
}

export function InlineNotice({
  text,
  tone = 'info',
  style,
}: {
  text: string;
  tone?: 'info' | 'warning' | 'danger' | 'success';
  style?: StyleProp<ViewStyle>;
}) {
  const { palette } = useAppShell();
  const toneMap = {
    info: { bg: palette.infoSoft, fg: palette.info, icon: CloudOff },
    warning: { bg: palette.warningSoft, fg: palette.warning, icon: CircleAlert },
    danger: { bg: palette.dangerSoft, fg: palette.danger, icon: ShieldAlert },
    success: { bg: palette.successSoft, fg: palette.success, icon: CircleCheck },
  } as const;
  const value = toneMap[tone];
  const Icon = value.icon;
  return (
    <View
      accessibilityRole="alert"
      accessibilityLiveRegion={tone === 'danger' ? 'assertive' : 'polite'}
      style={[styles.notice, { backgroundColor: value.bg, borderColor: value.fg }, style]}
    >
      <Icon color={value.fg} size={17} strokeWidth={2} />
      <Text style={[styles.noticeText, { color: value.fg }]} maxFontSizeMultiplier={1.8}>
        {text}
      </Text>
    </View>
  );
}

export function PressableRow({
  children,
  onPress,
  accessibilityLabel,
  testID,
  disabled = false,
}: {
  children: ReactNode;
  onPress?: () => void;
  accessibilityLabel?: string;
  testID?: string;
  disabled?: boolean;
}) {
  const { palette } = useAppShell();
  if (!onPress) {
    return <View style={[styles.rowShell, { borderColor: palette.border, backgroundColor: palette.surface }]}>{children}</View>;
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.rowShell,
        {
          borderColor: pressed ? palette.borderStrong : palette.border,
          backgroundColor: pressed ? palette.surfacePressed : palette.surface,
          opacity: disabled ? 0.55 : 1,
        },
      ]}
      testID={testID}
    >
      {children}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  header: {
    minHeight: 68,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  headerCopy: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: typeScale.hero,
    lineHeight: 34,
    fontWeight: '700',
    letterSpacing: 0,
  },
  subtitle: {
    marginTop: 2,
    fontSize: typeScale.label,
    lineHeight: 18,
    fontWeight: '500',
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  iconButton: {
    width: touchTarget,
    height: touchTarget,
    borderRadius: radius.control,
    borderWidth: layout.hairline,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionButton: {
    minHeight: touchTarget,
    minWidth: touchTarget,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.control,
    borderWidth: layout.hairline,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  actionButtonCompact: {
    minHeight: 44,
    paddingHorizontal: spacing.md,
  },
  actionLabel: {
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
    fontWeight: '600',
    flexShrink: 1,
  },
  pill: {
    minHeight: 26,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: layout.hairline,
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: spacing.xs,
  },
  pillLabel: {
    fontSize: typeScale.caption,
    lineHeight: 16,
    fontWeight: '600',
  },
  providerBadge: {
    minHeight: 23,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.pill,
    borderWidth: layout.hairline,
    alignItems: 'center',
    justifyContent: 'center',
  },
  providerLabel: {
    fontSize: 11,
    lineHeight: 15,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  sectionHeader: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.xl,
    paddingBottom: spacing.sm,
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  sectionCopy: {
    flex: 1,
    minWidth: 0,
  },
  sectionTitle: {
    fontSize: typeScale.body,
    lineHeight: 22,
    fontWeight: '700',
  },
  sectionDetail: {
    marginTop: 2,
    fontSize: typeScale.caption,
    lineHeight: 17,
  },
  stateView: {
    marginHorizontal: spacing.lg,
    marginVertical: spacing.xl,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.xxl,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    alignItems: 'center',
    gap: spacing.sm,
  },
  stateTitle: {
    marginTop: spacing.xs,
    fontSize: typeScale.body,
    lineHeight: 23,
    fontWeight: '700',
    textAlign: 'center',
  },
  stateBody: {
    fontSize: typeScale.bodySmall,
    lineHeight: 21,
    textAlign: 'center',
  },
  notice: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  noticeText: {
    flex: 1,
    fontSize: typeScale.label,
    lineHeight: 19,
    fontWeight: '500',
  },
  rowShell: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
  },
});
