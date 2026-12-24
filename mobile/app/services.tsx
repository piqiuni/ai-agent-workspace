import { useRouter } from 'expo-router';
import { ProductionEntryState } from '../src/components/ProductionEntryState';
import { useGatewaySource } from '../src/features/connect';
import {
  ServicesListView,
  useGatewayServices,
} from '../src/features/services';
import { useAppShell } from '../src/state/AppShellContext';

export default function ServicesRoute() {
  const router = useRouter();
  const { copy } = useAppShell();
  const source = useGatewaySource();
  const real = useGatewayServices(source, true);

  if (real.kind === 'unavailable') {
    return (
      <ProductionEntryState
        condition={real.condition}
        title={copy.services.title}
        subtitle={copy.services.subtitle}
        onReconnect={() => router.push('/connect')}
        onBack={() => router.back()}
      />
    );
  }

  return (
    <ServicesListView
      state={real.state}
      onRefresh={real.refresh}
      backAction={{ label: copy.common.back, onPress: () => router.back() }}
    />
  );
}
