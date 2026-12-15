import type { ReviewPeriodInput } from "../reviews/period.js";

export interface AutomationRule {
  id: string;
  userId: string;
  projectId: string;
  revision: number;
  enabled: boolean;
  timeZone: string;
  trigger: { kind: "weekly"; weekday: number; hour: number }
    | { kind: "status"; status: string };
  nextAt: number | null;
  createdAt: number;
}

export interface AutomationRun {
  id: string;
  ruleId: string;
  occurrence: string;
  at: number;
  status: "pending" | "ready" | "failed" | "blocked" | "unknown";
  reason: string | null;
  period: ReviewPeriodInput;
}
