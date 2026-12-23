import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  Check,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  ExternalLink,
  MessageSquareText,
  Send,
  ShieldAlert,
  X,
} from 'lucide-react-native';
import { ActionButton, InlineNotice, StatusPill } from '../../components/common';
import { useAppShell } from '../../state/AppShellContext';
import { layout, minimumTouchTarget, radius, spacing, typeScale } from '../../theme/tokens';
import type {
  InboxAction,
  InboxFormField,
  InboxFormValue,
  InboxPhase,
  InboxSelectOption,
  MobileInboxItem,
} from './types';
import { validateInboxForm } from './inboxValidation';

const KIND_ICONS = {
  approval: ShieldAlert,
  'user-input': MessageSquareText,
  failure: CircleAlert,
  completion: CircleCheck,
  unknown: CircleHelp,
} as const;

function kindLabel(kind: MobileInboxItem['kind'], copy: ReturnType<typeof useAppShell>['copy']) {
  if (kind === 'approval') return copy.inbox.approval;
  if (kind === 'user-input') return copy.inbox.input;
  if (kind === 'failure') return copy.inbox.failure;
  if (kind === 'completion') return copy.inbox.completion;
  return copy.inbox.unknown;
}

function actionLabel(action: InboxAction, copy: ReturnType<typeof useAppShell>['copy']) {
  if (action === 'approve') return copy.inbox.approve;
  if (action === 'deny') return copy.inbox.deny;
  if (action === 'select') return copy.inbox.sendSelection;
  return copy.inbox.respond;
}

function scopeLabel(
  scope: NonNullable<MobileInboxItem['permissionOptions']>[number]['scope'],
  copy: ReturnType<typeof useAppShell>['copy'],
): string {
  if (scope === 'once') return copy.inbox.permissionOnce;
  if (scope === 'session') return copy.inbox.permissionSession;
  if (scope === 'persistent') return copy.inbox.permissionPersistent;
  return copy.inbox.permissionUnknown;
}

function optionId(option: string | InboxSelectOption): string {
  return typeof option === 'string' ? option : option.id;
}

function optionLabel(option: string | InboxSelectOption): string {
  return typeof option === 'string' ? option : option.label;
}

function FormField({
  field,
  value,
  disabled,
  onChange,
}: {
  readonly field: InboxFormField;
  readonly value: InboxFormValue | undefined;
  readonly disabled: boolean;
  readonly onChange: (value: InboxFormValue) => void;
}) {
  const { palette } = useAppShell();
  if (field.type === 'boolean') {
    return (
      <View style={styles.booleanField}>
        <Text style={[styles.fieldLabel, styles.flexText, { color: palette.text }]}>
          {field.label}
        </Text>
        <Switch
          accessibilityLabel={field.label}
          value={value === true}
          onValueChange={onChange}
          disabled={disabled}
        />
      </View>
    );
  }
  if (field.type === 'select') {
    return (
      <View style={styles.field}>
        <Text style={[styles.fieldLabel, { color: palette.text }]}>{field.label}</Text>
        <View accessibilityRole="radiogroup" accessibilityLabel={field.label} style={styles.optionRow}>
          {field.options.map((option) => {
            const id = optionId(option);
            const selected = value === id;
            return (
              <Pressable
                key={id}
                accessibilityRole="radio"
                accessibilityLabel={`${field.label}: ${optionLabel(option)}`}
                accessibilityState={{ checked: selected, disabled }}
                disabled={disabled}
                onPress={() => onChange(id)}
                style={[
                  styles.option,
                  {
                    borderColor: selected ? palette.accent : palette.border,
                    backgroundColor: selected ? palette.accentSoft : palette.canvasMuted,
                    opacity: disabled ? 0.5 : 1,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.optionLabel,
                    { color: selected ? palette.accentText : palette.textSecondary },
                  ]}
                >
                  {optionLabel(option)}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    );
  }
  if (field.type === 'multiselect') {
    const selectedValues = Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === 'string')
      : [];
    return (
      <View style={styles.field}>
        <Text style={[styles.fieldLabel, { color: palette.text }]}>{field.label}</Text>
        <View
          accessibilityRole="group"
          accessibilityLabel={field.label}
          style={styles.optionRow}
        >
          {field.options.map((option) => {
            const id = optionId(option);
            const selected = selectedValues.includes(id);
            return (
              <Pressable
                key={id}
                accessibilityRole="checkbox"
                accessibilityLabel={`${field.label}: ${optionLabel(option)}`}
                accessibilityState={{ checked: selected, disabled }}
                disabled={disabled}
                onPress={() =>
                  onChange(
                    selected
                      ? selectedValues.filter((entry) => entry !== id)
                      : [...selectedValues, id],
                  )
                }
                style={[
                  styles.option,
                  {
                    borderColor: selected ? palette.accent : palette.border,
                    backgroundColor: selected ? palette.accentSoft : palette.canvasMuted,
                    opacity: disabled ? 0.5 : 1,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.optionLabel,
                    { color: selected ? palette.accentText : palette.textSecondary },
                  ]}
                  maxFontSizeMultiplier={1.7}
                >
                  {optionLabel(option)}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    );
  }
  if (field.type !== 'text' && field.type !== 'textarea') return null;
  return (
    <View style={styles.field}>
      <Text style={[styles.fieldLabel, { color: palette.text }]}>{field.label}</Text>
      <TextInput
        accessibilityLabel={field.label}
        value={typeof value === 'string' ? value : ''}
        onChangeText={onChange}
        editable={!disabled}
        multiline={field.type === 'textarea'}
        maxLength={field.maxLength}
        secureTextEntry={field.secret === true}
        textAlignVertical={field.type === 'textarea' ? 'top' : 'center'}
        placeholderTextColor={palette.faint}
        style={[
          styles.input,
          field.type === 'textarea' && styles.textarea,
          {
            color: palette.text,
            backgroundColor: palette.canvasMuted,
            borderColor: palette.border,
            opacity: disabled ? 0.55 : 1,
          },
        ]}
      />
    </View>
  );
}

export function InboxItemCard({
  item,
  phase,
  values,
  actionActive,
  selectedOptionId,
  onAction,
  onOptionChange,
  onValueChange,
  onOpenSession,
}: {
  readonly item: MobileInboxItem;
  readonly phase: InboxPhase;
  readonly values: Readonly<Record<string, InboxFormValue>>;
  readonly actionActive: boolean;
  readonly selectedOptionId: string;
  readonly onAction: (action: InboxAction) => void;
  readonly onOptionChange: (optionId: string) => void;
  readonly onValueChange: (fieldId: string, value: InboxFormValue) => void;
  readonly onOpenSession: () => void;
}) {
  const { palette, copy } = useAppShell();
  const Icon = KIND_ICONS[item.kind];
  const actionable = item.status === 'open' && phase === 'ready' && !actionActive;
  const formValid = validateInboxForm(item.form, values);
  const allowed = item.allowedActions.map((action) => actionLabel(action, copy)).join(' · ');
  const permissionOptions = item.permissionOptions ?? [];
  const selectedPermissionOption = permissionOptions.some(
    (option) => option.id === selectedOptionId,
  )
    ? selectedOptionId
    : null;
  const iconColor =
    item.severity === 'danger'
      ? palette.danger
      : item.severity === 'warning'
        ? palette.warning
        : palette.accentText;

  return (
    <View
      style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}
      testID={`inbox-${item.id}`}
    >
      <View style={styles.topRow}>
        <View style={styles.kindRow}>
          <Icon color={iconColor} size={19} strokeWidth={2} />
          <StatusPill
            label={kindLabel(item.kind, copy)}
            tone={
              item.severity === 'danger'
                ? 'danger'
                : item.severity === 'warning'
                  ? 'warning'
                  : 'neutral'
            }
          />
        </View>
        {item.status === 'resolved' ? (
          <StatusPill label={copy.inbox.resolved} tone="success" />
        ) : null}
        {item.status === 'acting' ? (
          <ActivityIndicator
            accessibilityLabel={copy.inbox.submitting}
            color={palette.accentText}
            size="small"
          />
        ) : null}
      </View>

      <Text style={[styles.title, { color: palette.text }]} maxFontSizeMultiplier={1.8}>
        {item.title}
      </Text>
      <Text style={[styles.summary, { color: palette.textSecondary }]} maxFontSizeMultiplier={1.9}>
        {item.summary}
      </Text>
      <Text style={[styles.context, { color: palette.muted }]} maxFontSizeMultiplier={1.7}>
        {item.workspaceLabel} · {item.hostLabel}
      </Text>

      {item.status === 'expired' ? (
        <InlineNotice text={copy.inbox.expired} tone="warning" />
      ) : null}
      {item.status === 'outcome_unknown' ? (
        <InlineNotice text={copy.inbox.outcomeUnknown} tone="danger" />
      ) : null}
      {item.status === 'acting' ? (
        <Text style={[styles.statusNote, { color: palette.accentText }]}>
          {copy.inbox.submitting}
        </Text>
      ) : null}
      {item.requiresConfirmation && actionable ? (
        <InlineNotice text={copy.inbox.highRisk} tone="info" />
      ) : null}

      {item.kind === 'user-input' && item.status === 'open' ? (
        <View style={styles.form}>
          {item.form.map((field) => (
            <FormField
              key={field.id}
              field={field}
              value={values[field.id]}
              disabled={!actionable}
              onChange={(value) => onValueChange(field.id, value)}
            />
          ))}
        </View>
      ) : null}
      {permissionOptions.length > 0 && item.status === 'open' ? (
        <View style={styles.field}>
          <Text style={[styles.fieldLabel, { color: palette.text }]}>
            {copy.inbox.permissionOptions}
          </Text>
          <View
            accessibilityRole="radiogroup"
            accessibilityLabel={copy.inbox.permissionOptions}
            style={styles.optionRow}
          >
            {permissionOptions.map((option) => {
              const selected = selectedPermissionOption === option.id;
              const scope = scopeLabel(option.scope, copy);
              return (
                <Pressable
                  key={option.id}
                  accessibilityRole="radio"
                  accessibilityLabel={`${option.name}: ${scope}`}
                  accessibilityState={{ checked: selected, disabled: !actionable }}
                  disabled={!actionable}
                  onPress={() => onOptionChange(option.id)}
                  style={[
                    styles.option,
                    {
                      borderColor: selected ? palette.accent : palette.border,
                      backgroundColor: selected ? palette.accentSoft : palette.canvasMuted,
                      opacity: actionable ? 1 : 0.5,
                    },
                  ]}
                  testID={`inbox-option-${option.id}`}
                >
                  <Text
                    style={[
                      styles.optionLabel,
                      { color: selected ? palette.accentText : palette.textSecondary },
                    ]}
                    maxFontSizeMultiplier={1.7}
                  >
                    {option.name}
                  </Text>
                  <Text style={[styles.scopeNote, { color: palette.muted }]}>
                    {scope}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}

      {item.allowedActions.length ? (
        <Text style={[styles.allowed, { color: palette.muted }]}>
          {copy.inbox.allowed}: {allowed}
        </Text>
      ) : null}

      <View style={styles.actions}>
        {item.allowedActions.includes('approve') ? (
          <ActionButton
            label={copy.inbox.approve}
            icon={Check}
            variant="primary"
            compact
            disabled={!actionable}
            onPress={() => onAction('approve')}
            testID={`inbox-approve-${item.id}`}
          />
        ) : null}
        {item.allowedActions.includes('deny') ? (
          <ActionButton
            label={copy.inbox.deny}
            icon={X}
            variant="secondary"
            compact
            disabled={!actionable}
            onPress={() => onAction('deny')}
            testID={`inbox-deny-${item.id}`}
          />
        ) : null}
        {item.allowedActions.includes('respond') ? (
          <ActionButton
            label={copy.inbox.respond}
            icon={Send}
            variant="primary"
            compact
            disabled={!actionable || !formValid}
            onPress={() => onAction('respond')}
            testID={`inbox-respond-${item.id}`}
          />
        ) : null}
        {item.allowedActions.includes('select') ? (
          <ActionButton
            label={copy.inbox.sendSelection}
            icon={Send}
            variant="primary"
            compact
            disabled={!actionable || selectedPermissionOption === null}
            onPress={() => onAction('select')}
            testID={`inbox-select-${item.id}`}
          />
        ) : null}
        {item.sessionId ? (
          <ActionButton
            label={copy.inbox.openSession}
            icon={ExternalLink}
            variant="ghost"
            compact
            onPress={onOpenSession}
            testID={`inbox-open-${item.id}`}
          />
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    padding: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.card,
    gap: spacing.sm,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  kindRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexShrink: 1,
  },
  title: {
    fontSize: typeScale.body,
    lineHeight: 22,
    fontWeight: '700',
  },
  summary: {
    fontSize: typeScale.bodySmall,
    lineHeight: 21,
  },
  context: {
    fontSize: typeScale.caption,
    lineHeight: 18,
  },
  statusNote: {
    fontSize: typeScale.label,
    lineHeight: 19,
    fontWeight: '600',
  },
  form: {
    gap: spacing.md,
    paddingTop: spacing.xs,
  },
  field: {
    gap: spacing.xs,
  },
  fieldLabel: {
    fontSize: typeScale.label,
    lineHeight: 19,
    fontWeight: '600',
  },
  flexText: {
    flex: 1,
    minWidth: 0,
  },
  booleanField: {
    minHeight: minimumTouchTarget,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  optionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  option: {
    minHeight: minimumTouchTarget,
    minWidth: minimumTouchTarget,
    paddingHorizontal: spacing.md,
    borderWidth: layout.hairline,
    borderRadius: radius.control,
    alignItems: 'center',
    justifyContent: 'center',
  },
  optionLabel: {
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
    fontWeight: '600',
  },
  scopeNote: {
    fontSize: typeScale.caption,
    lineHeight: 17,
  },
  input: {
    minHeight: minimumTouchTarget,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderWidth: layout.hairline,
    borderRadius: radius.control,
    fontSize: typeScale.bodySmall,
    lineHeight: 20,
  },
  textarea: {
    minHeight: 96,
  },
  allowed: {
    fontSize: typeScale.caption,
    lineHeight: 18,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    paddingTop: spacing.xs,
  },
});
