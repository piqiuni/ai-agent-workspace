import type {
  CreateDelegationInput,
  DelegationApplyPreflightResponse,
  DelegationDispatchIntentResponse,
  DelegationExecutionResponse,
  DelegationQueueResponse,
  DelegationReviewsResponse,
  DelegationResponse,
  DelegationRuntimeResponse,
  DelegationScheduleIntentConfirmationResponse,
  DelegationScheduleIntentPreparationResponse,
  DelegationScheduleResponse,
  DelegationsResponse,
} from './types';
import { request, jsonBody } from './core';

export const delegationsApi = {
  /** Bounded plan reviews; each entry carries the read-only rounds projection. */
  async delegationReviews(): Promise<DelegationReviewsResponse> {
    return request<DelegationReviewsResponse>('/delegation-reviews');
  },

  async delegations(): Promise<DelegationsResponse> {
    return request<DelegationsResponse>('/delegations');
  },

  async createDelegation(input: CreateDelegationInput): Promise<DelegationResponse> {
    return request<DelegationResponse>('/delegations', jsonBody(input));
  },

  async delegation(id: string): Promise<DelegationResponse> {
    return request<DelegationResponse>(`/delegations/${encodeURIComponent(id)}`);
  },

  async delegationExecution(id: string): Promise<DelegationExecutionResponse> {
    return request<DelegationExecutionResponse>(
      `/delegations/${encodeURIComponent(id)}/execution`,
    );
  },

  /** Read-only human-confirmation preflight; it never merges or applies. */
  async delegationApplyPreflight(
    id: string,
  ): Promise<DelegationApplyPreflightResponse> {
    return request<DelegationApplyPreflightResponse>(
      `/delegations/${encodeURIComponent(id)}/apply-preflight`,
    );
  },

  async delegationRuntime(id: string): Promise<DelegationRuntimeResponse> {
    return request<DelegationRuntimeResponse>(
      `/delegations/${encodeURIComponent(id)}/runtime`,
    );
  },

  async cancelDelegationRuntime(
    delegationId: string,
    executionId: string,
  ): Promise<DelegationRuntimeResponse> {
    return request<DelegationRuntimeResponse>(
      `/delegations/${encodeURIComponent(delegationId)}/runtime/${encodeURIComponent(executionId)}/cancel`,
      jsonBody({}),
    );
  },

  async delegationQueue(): Promise<DelegationQueueResponse> {
    return request<DelegationQueueResponse>('/delegations/queue');
  },

  async delegationSchedule(options: {
    maxParallel?: number;
    maxPerHost?: number;
    maxPerWorkspace?: number;
  } = {}): Promise<DelegationScheduleResponse> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(options)) {
      if (value !== undefined) params.set(key, String(value));
    }
    const suffix = params.toString() ? `?${params.toString()}` : '';
    return request<DelegationScheduleResponse>(`/delegations/schedule${suffix}`);
  },

  async prepareDelegationScheduleIntents(
    delegationIds: string[],
    limits: { maxParallel?: number; maxPerHost?: number; maxPerWorkspace?: number } = {},
  ): Promise<DelegationScheduleIntentPreparationResponse> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(limits)) {
      if (value !== undefined) params.set(key, String(value));
    }
    const suffix = params.toString() ? `?${params.toString()}` : '';
    return request<DelegationScheduleIntentPreparationResponse>(
      `/delegations/schedule/dispatch-intents${suffix}`,
      jsonBody({ delegationIds }),
    );
  },

  async confirmDelegationScheduleIntents(
    delegationIds: string[],
  ): Promise<DelegationScheduleIntentConfirmationResponse> {
    return request<DelegationScheduleIntentConfirmationResponse>(
      '/delegations/schedule/dispatch-intents/confirm',
      jsonBody({ delegationIds }),
    );
  },

  async delegationDispatchIntent(id: string): Promise<DelegationDispatchIntentResponse> {
    return request<DelegationDispatchIntentResponse>(
      `/delegations/${encodeURIComponent(id)}/dispatch-intent`,
    );
  },

  /** Records a pending intent; it never starts a delegation or contacts a Provider. */
  async createDelegationDispatchIntent(
    id: string,
  ): Promise<DelegationDispatchIntentResponse> {
    return request<DelegationDispatchIntentResponse>(
      `/delegations/${encodeURIComponent(id)}/dispatch-intent`,
      jsonBody({}),
    );
  },

  /** Records the human decision; it still never starts a delegation. */
  async confirmDelegationDispatchIntent(
    id: string,
  ): Promise<DelegationDispatchIntentResponse> {
    return request<DelegationDispatchIntentResponse>(
      `/delegations/${encodeURIComponent(id)}/dispatch-intent/confirm`,
      jsonBody({}),
    );
  },

  async cancelDelegationDispatchIntent(
    id: string,
  ): Promise<DelegationDispatchIntentResponse> {
    return request<DelegationDispatchIntentResponse>(
      `/delegations/${encodeURIComponent(id)}/dispatch-intent/cancel`,
      jsonBody({}),
    );
  },
};
