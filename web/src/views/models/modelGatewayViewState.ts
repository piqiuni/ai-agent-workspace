import type { MessageKey } from '../../i18n/types';
import type {
  AttemptState,
  ModelAuthMode,
  ModelEndpoint,
  ModelNetworkClass,
  ModelProtocol,
} from './modelGatewayApi';

export type ModelGatewayTab = 'chat' | 'endpoints' | 'assistants';

export interface EndpointFormState {
  displayName: string;
  baseUrl: string;
  protocol: ModelProtocol;
  networkClass: ModelNetworkClass;
  authMode: ModelAuthMode;
  credential: string;
  providerAccountId: string;
  modelId: string;
}

export interface AssistantFormState {
  displayName: string;
  modelChoice: string;
  systemPrompt: string;
  temperature: string;
  maxTokens: string;
}

export interface ModelChoice {
  value: string;
  endpointId: string;
  modelId: string;
  label: string;
}

export const EMPTY_ENDPOINT_FORM: EndpointFormState = {
  displayName: '',
  baseUrl: '',
  protocol: 'openai-compatible-chat',
  networkClass: 'loopback',
  authMode: 'none',
  credential: '',
  providerAccountId: '',
  modelId: '',
};

export const EMPTY_ASSISTANT_FORM: AssistantFormState = {
  displayName: '',
  modelChoice: '',
  systemPrompt: '',
  temperature: '',
  maxTokens: '',
};

export function modelChoiceValue(endpointId: string, modelId: string): string {
  return `${endpointId}::${modelId}`;
}

export function buildModelChoices(endpoints: ModelEndpoint[]): ModelChoice[] {
  return endpoints.flatMap((endpoint) => {
    if (!endpoint.enabled) return [];
    return endpoint.models
      .filter((model) => model.capabilities.streaming === 'supported')
      .map((model) => ({
        value: modelChoiceValue(endpoint.id, model.modelId),
        endpointId: endpoint.id,
        modelId: model.modelId,
        label: `${endpoint.displayName} / ${model.modelId}`,
      }));
  });
}

export function requiredAuthForProtocol(protocol: ModelProtocol): Exclude<ModelAuthMode, 'none'> {
  if (protocol === 'anthropic-messages') return 'anthropic-api-key';
  if (protocol === 'gemini-generate-content') return 'gemini-api-key';
  return 'bearer';
}

export function networkKey(value: ModelNetworkClass): MessageKey {
  if (value === 'public-https') return 'models.endpoint.networkPublic';
  if (value === 'owner-private') return 'models.endpoint.networkPrivate';
  return 'models.endpoint.networkLoopback';
}

export function attemptKey(state: AttemptState, cancelRequested: boolean): MessageKey {
  if (cancelRequested) return 'models.chat.stopRequested';
  if (state === 'completed') return 'models.chat.completed';
  if (state === 'canceled') return 'models.chat.canceled';
  if (state === 'failed_before_dispatch') return 'models.chat.failedBeforeDispatch';
  if (state === 'failed_upstream') return 'models.chat.failedUpstream';
  if (state === 'outcome_unknown') return 'models.chat.outcomeUnknown';
  return 'models.chat.inFlight';
}

export function parseEventData<T>(event: Event): T | null {
  try {
    return JSON.parse((event as MessageEvent<string>).data) as T;
  } catch {
    return null;
  }
}
