import { RefreshCw } from 'lucide-react-native';
import { ActionButton, ScreenContainer, ScreenHeader, StateView } from './common';
import type { ProductionEntryCondition } from '../features/connect/productionEntryMatrix';
import { productionEntryStatePresentation } from '../features/connect/productionEntryPresentation';
import { useAppShell } from '../state/AppShellContext';

export function ProductionEntryState({
  condition,
  title,
  subtitle,
  trackingIssue = null,
  onReconnect,
  onBack,
}: {
  readonly condition: ProductionEntryCondition;
  readonly title: string;
  readonly subtitle?: string;
  readonly trackingIssue?: string | null;
  readonly onReconnect?: () => void;
  readonly onBack?: () => void;
}) {
  const { copy } = useAppShell();
  const presentation = productionEntryStatePresentation(condition, copy);
  const body = trackingIssue
    ? `${presentation.body} ${copy.common.trackedBy.replace('{issue}', trackingIssue)}`
    : presentation.body;
  return (
    <ScreenContainer>
      <ScreenHeader
        title={title}
        subtitle={subtitle}
        backAction={onBack ? { label: copy.common.back, onPress: onBack } : undefined}
      />
      <StateView
        kind={presentation.kind}
        title={presentation.title}
        body={body}
        action={
          presentation.canReconnect && onReconnect ? (
            <ActionButton
              label={copy.connect.retry}
              icon={RefreshCw}
              compact
              variant="secondary"
              onPress={onReconnect}
              testID="production-entry-reconnect"
            />
          ) : undefined
        }
      />
    </ScreenContainer>
  );
}
