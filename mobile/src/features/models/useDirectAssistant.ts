import { createContext, useContext } from 'react';
import type { MobileModelController } from './modelController';
import type { MobileModelState } from './types';

export interface DirectAssistantScopeValue {
  readonly state: MobileModelState;
  readonly controller: MobileModelController | null;
}

export const DirectAssistantContext = createContext<DirectAssistantScopeValue | null>(null);

export function useDirectAssistant(): DirectAssistantScopeValue {
  const value = useContext(DirectAssistantContext);
  if (!value) {
    throw new Error('useDirectAssistant must be used inside DirectAssistantProvider');
  }
  return value;
}
