import { useRouter } from 'expo-router';
import { UsageSummaryView } from '../src/features/usage/UsageSummaryView';
import { useAppShell } from '../src/state/AppShellContext';
import { ProductionEntryState } from '../src/components/ProductionEntryState';
import { useGatewaySource } from '../src/features/connect';
import { classifyProductionEntryCondition } from '../src/features/connect/productionEntryMatrix';
import { demoRuntime } from '@sovrel-mobile-demo/runtime';

export default function UsageRoute() {
  const router = useRouter();
  const { copy, scenarioId, demoPreviewAvailable } = useAppShell();
  const source = useGatewaySource();
  const condition = classifyProductionEntryCondition(source, demoPreviewAvailable);
  const demoEnabled = condition === 'demo';
  const { state, reload } = demoRuntime.useDemoUsage(demoEnabled, scenarioId);

  if (!demoEnabled) {
    return (
      <ProductionEntryState
        condition={condition}
        title={copy.usage.title}
        subtitle={copy.usage.subtitle}
        trackingIssue="#414"
        onReconnect={() => router.push('/connect')}
        onBack={() => router.back()}
      />
    );
  }

  return (
    <UsageSummaryView
      state={state}
      onLoad={(range) => reload(range)}
      onRefresh={() => reload()}
      backAction={{ label: copy.common.back, onPress: () => router.back() }}
    />
  );
}
