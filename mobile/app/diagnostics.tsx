import { useRouter } from 'expo-router';
import { ProductionEntryState } from '../src/components/ProductionEntryState';
import { useGatewaySource } from '../src/features/connect';
import {
  DiagnosticsView,
  useGatewayDiagnostics,
} from '../src/features/diagnostics';
import { useAppShell } from '../src/state/AppShellContext';

export default function DiagnosticsRoute() {
  const router = useRouter();
  const { copy } = useAppShell();
  const source = useGatewaySource();
  const real = useGatewayDiagnostics(source, true);

  if (real.kind === 'unavailable') {
    return (
      <ProductionEntryState
        condition={real.condition}
        title={copy.diagnostics.title}
        subtitle={copy.diagnostics.subtitle}
        onReconnect={() => router.push('/connect')}
        onBack={() => router.back()}
      />
    );
  }

  return (
    <DiagnosticsView
      state={real.state}
      onRefresh={real.refresh}
      backAction={{ label: copy.common.back, onPress: () => router.back() }}
    />
  );
}
