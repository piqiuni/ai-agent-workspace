import { promises as fsp } from "node:fs";
import path from "node:path";

export function validateRunId(runId) {
  if (typeof runId !== "string" || !/^[A-Za-z0-9._-]{1,80}$/.test(runId)) {
    throw new Error("run-id must contain 1-80 letters, digits, dots, underscores, or hyphens");
  }
  return runId;
}

export async function createExclusiveEvidenceDirectory(root, runId) {
  validateRunId(runId);
  if (runId === "build-stamp.json") {
    throw new Error("run-id is reserved for the build stamp");
  }
  const parent = path.resolve(root, "artifacts", "verify-sovrel");
  const target = path.resolve(parent, runId);
  if (!target.startsWith(`${parent}${path.sep}`)) {
    throw new Error("evidence path escaped the artifact root");
  }
  await fsp.mkdir(parent, { recursive: true });
  await fsp.mkdir(target);
  return target;
}
