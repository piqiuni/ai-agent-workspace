import Constants from 'expo-constants';
import { createMobileRuntimeConfig, parseDemoPreviewEnabled } from './gatewayPort';

const extra = Constants.expoConfig?.extra;

export const MOBILE_RUNTIME_CONFIG = Object.freeze({
  ...createMobileRuntimeConfig(extra),
  demoPreviewEnabled: parseDemoPreviewEnabled(
    typeof extra === 'object' && extra !== null && !Array.isArray(extra)
      ? (extra as Record<string, unknown>).demoPreviewEnabled
      : undefined,
  ),
});
