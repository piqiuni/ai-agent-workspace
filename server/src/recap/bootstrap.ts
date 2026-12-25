import type { Express } from "express";
import { ensureProvenanceSchema } from "../sessions/provenance.js";
import { createRecapRouter } from "./router.js";
import {
  ensureRecapScheduleSchema,
  recoverInterruptedRecapClaims,
  startRecapScheduler,
} from "./scheduler.js";
import { ensureRecapSchema, recoverInterruptedRecapRuns } from "./store.js";

/** Initialize Recap & provenance schemas, mark interrupted runs/claims unknown, mount /api/recap, and start scheduler. */
export function mountRecapSubsystem(app: Express): void {
  ensureProvenanceSchema();
  ensureRecapSchema();
  ensureRecapScheduleSchema();
  recoverInterruptedRecapRuns();
  recoverInterruptedRecapClaims();
  app.use("/api/recap", createRecapRouter());
  startRecapScheduler();
}

export { stopRecapScheduler } from "./scheduler.js";
