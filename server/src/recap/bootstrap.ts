import type { Express } from "express";
import { ensureProvenanceSchema } from "../sessions/provenance.js";
import { createRecapRouter } from "./router.js";
import { ensureRecapSchema, recoverInterruptedRecapRuns } from "./store.js";

/** Initialize Recap & provenance schemas, mark interrupted runs unknown, and mount /api/recap. */
export function mountRecapSubsystem(app: Express): void {
  ensureProvenanceSchema();
  ensureRecapSchema();
  recoverInterruptedRecapRuns();
  app.use("/api/recap", createRecapRouter());
}
