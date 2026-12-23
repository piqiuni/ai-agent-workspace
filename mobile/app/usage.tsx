import { useRouter } from 'expo-router';
import { UsageSummaryView } from '../src/features/usage/UsageSummaryView';
import { useAppShell } from '../src/state/AppShellContext';
import { ProductionEntryState } from '../src/components/ProductionEntryState';
import { useGatewaySource } from '../src/features/connect';
import { classifyProductionEntryCondition } from '../src/features/connect/productionEntryMatrix';
import { useGatewayUsage } from '../src/features/usage/useGatewayUsage';
import { demoRuntime } from '@sovrel-mobile-demo/runtime';

export default function UsageRoute() {
  const router = useRouter();
  const { copy, scenarioId, demoPreviewAvailable } = useAppShell();
  const source = useGatewaySource();
  const condition = classifyProductionEntryCondition(source, demoPreviewAvailable);
  const demoEnabled = condition === 'demo';
  const demo = demoRuntime.useDemoUsage(demoEnabled, scenarioId);
  const real = useGatewayUsage(source, !demoEnabled);

  if (demoEnabled) {
    return (
      <UsageSummaryView
        state={demo.state}
        onLoad={(range) => demo.reload(range)}
        onRefresh={() => demo.reload()}
        backAction={{ label: copy.common.back, onPress: () => router.back() }}
      />
    );
  }

  if (real.kind === 'unavailable') {
    return (
      <ProductionEntryState
        condition={real.condition}
        title={copy.usage.title}
        subtitle={copy.usage.subtitle}
        onReconnect={() => router.push('/connect')}
        onBack={() => router.back()}
      />
    );
  }

  return (
    <UsageSummaryView
      state={real.state}
      onLoad={(range) => real.reload(range)}
      onRefresh={() => real.reload()}
      backAction={{ label: copy.common.back, onPress: () => router.back() }}
    />
  );
}
