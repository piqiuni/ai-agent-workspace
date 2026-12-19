import type { ModelAttemptUsage, ModelFinishReason, ModelAttemptState } from "./types.js";

export type ModelAttemptEventType =
  | "text_delta"
  | "reasoning_delta"
  | "usage"
  | "attempt_end";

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
