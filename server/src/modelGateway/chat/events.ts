import type { ModelAttemptUsage, ModelFinishReason, ModelAttemptState } from "./types.js";

export type ModelAttemptEventType =
  | "text_delta"
  | "reasoning_delta"
  | "usage"
  | "attempt_end";

export type ModelAttemptAppendableEventType = Exclude<
  ModelAttemptEventType,
  "text_delta" | "attempt_end"
>;

export const MAX_MODEL_ATTEMPT_STREAM_EVENTS = 20_000;
export const MAX_MODEL_ATTEMPT_EVENTS = MAX_MODEL_ATTEMPT_STREAM_EVENTS + 1;

export interface ModelAttemptEventData {
  delta?: string;
  usage?: ModelAttemptUsage;
  state?: ModelAttemptState;
  finishReason?: ModelFinishReason | null;
  errorCode?: string | null;
  errorPhase?: string | null;
}

export interface ModelAttemptEvent {
  attemptId: string;
  seq: number;
  type: ModelAttemptEventType;
  data: ModelAttemptEventData;
  createdAt: number;
}
