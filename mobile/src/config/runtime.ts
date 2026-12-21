import Constants from 'expo-constants';
import { createMobileRuntimeConfig } from './gatewayPort';

export const MOBILE_RUNTIME_CONFIG = createMobileRuntimeConfig(
  Constants.expoConfig?.extra,
);
