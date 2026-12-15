import type {
  AdvanceDelegationReviewControllerInput,
  AggregateDelegationReviewControllerInput,
  DelegationBatchCreateInput,
  DelegationBatchResponse,
  CreateDelegationInput,
  DelegationApplyPreflightResponse,
  DelegationDispatchIntentResponse,
  DelegationExecutionResponse,
  DelegationQueueResponse,
  DelegationReviewControllerAdvanceResponse,
  DelegationReviewControllerAggregateResponse,
  DelegationReviewControllerCancelResponse,
  DelegationReviewControllerResponse,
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

  /** Read-only inspection of a review's finite-round controller and aggregation. */
  async delegationReviewController(
    reviewId: string,
  ): Promise<DelegationReviewControllerResponse> {
    return request<DelegationReviewControllerResponse>(
      `/delegation-reviews/${encodeURIComponent(reviewId)}/controller`,
    );
  },

  /** Explicitly advance at most one bounded frontier step with `confirm: true`. */
  async advanceDelegationReviewController(
    reviewId: string,
    input: AdvanceDelegationReviewControllerInput = { confirm: true },
  ): Promise<DelegationReviewControllerAdvanceResponse> {
    return request<DelegationReviewControllerAdvanceResponse>(
      `/delegation-reviews/${encodeURIComponent(reviewId)}/controller/advance`,
      jsonBody(input),
    );
  },

  /** Explicitly cancel the round controller and any active executions. */
  async cancelDelegationReviewController(
    reviewId: string,
  ): Promise<DelegationReviewControllerCancelResponse> {
    return request<DelegationReviewControllerCancelResponse>(
      `/delegation-reviews/${encodeURIComponent(reviewId)}/controller/cancel`,
      jsonBody({}),
    );
  },

  /** Generate sanitized main-Agent summary, with optional explicit reinjection. */
  async aggregateDelegationReviewController(
    reviewId: string,
    input: AggregateDelegationReviewControllerInput = { reinject: false },
  ): Promise<DelegationReviewControllerAggregateResponse> {
    return request<DelegationReviewControllerAggregateResponse>(
      `/delegation-reviews/${encodeURIComponent(reviewId)}/controller/aggregate`,
      jsonBody(input),
    );
  },

  async delegations(): Promise<DelegationsResponse> {
    return request<DelegationsResponse>('/delegations');
  },

  async createDelegation(input: CreateDelegationInput): Promise<DelegationResponse> {
    return request<DelegationResponse>('/delegations', jsonBody(input));
  },

  async createDelegationBatch(
    input: DelegationBatchCreateInput,
    operationId?: string,
  ): Promise<DelegationBatchResponse> {
    const init = jsonBody(input);
    if (operationId) {
      init.headers = { ...(init.headers as Record<string, string>), 'Idempotency-Key': operationId };
    }
    return request<DelegationBatchResponse>('/delegations/batch', init);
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
