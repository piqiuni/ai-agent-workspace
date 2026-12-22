import { useRouter } from 'expo-router';
import { UsageSummaryView } from '../src/features/usage/UsageSummaryView';
import { useFixtureUsage } from '../src/features/usage/useFixtureUsage';
import { useAppShell } from '../src/state/AppShellContext';

export default function UsageRoute() {
  const router = useRouter();
  const { copy, scenarioId } = useAppShell();
  const { state, reload } = useFixtureUsage(scenarioId);

  return (
    <UsageSummaryView
      state={state}
      onLoad={(range) => reload(range)}
      onRefresh={() => reload()}
      backAction={{ label: copy.common.back, onPress: () => router.back() }}
    />
  );
}
