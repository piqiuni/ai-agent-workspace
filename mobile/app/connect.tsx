import { useRouter } from 'expo-router';
import { ConnectionScreen } from '../src/features/connect/ConnectionScreen';

export default function ConnectRoute() {
  const router = useRouter();
  return <ConnectionScreen onClose={() => router.back()} />;
}
