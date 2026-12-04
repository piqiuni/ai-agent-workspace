import type { ProviderCapabilityDescriptor } from '../../../../../server/src/contracts.js';

export interface HostProviderCapability extends ProviderCapabilityDescriptor {
  hostId: string;
}

export interface ProviderCapabilitiesResponse {
  providers: HostProviderCapability[];
}

export interface ModelInfo {
  id: string;
  displayName: string;
  description: string | null;
  isDefault: boolean;
  defaultReasoningEffort: string | null;
  supportedReasoningEfforts: string[];
}
