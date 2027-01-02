import { db } from "./db/core.js";
import { initializeSchema } from "./db/schema.js";

initializeSchema(db);

export { db } from "./db/core.js";
export {
  ensureIncrementalAutoVacuum,
  hubDbPath,
  pruneBoundedOperationalTables,
  readDbStorageStats,
  runIncrementalVacuum,
  type DbStorageStats,
} from "./db/core.js";
export {
  type HostConfig,
  type HostRow,
  type InsertWorkspaceInput,
  type PathMappingRow,
  type WorkspaceRow,
  WorkspacePathConflictError,
  deleteHost,
  deletePathMappingsForHost,
  deleteWorkspace,
  ensureDefaultLocalHost,
  findWorkspaceByCanonicalPath,
  getHost,
  getHostRuntimeCapabilityEvidence,
  getPathMappingForWorkspace,
  getWorkspace,
  insertHost,
  insertWorkspace,
  insertWorkspaceIfMissing,
  listHosts,
  listWorkspaces,
  revokeHostRuntimeCapabilityEvidence,
  saveHostRuntimeCapabilityEvidence,
  savePathMapping,
  updateHost,
  updateWorkspace,
  workspacePathIdentityKeyForStoredWorkspace,
} from "./db/hosts.js";
export * from "./db/delegations.js";
export * from "./db/delegationWorkerReviews.js";
export * from "./db/taskOperations.js";
export * from "./db/queuedMessages.js";
export * from "./db/agentMessages.js";
export * from "./db/agentMessageDispatchLease.js";
export * from "./db/projects.js";
export * from "./db/conversations.js";
export * from "./db/sideChats.js";
export * from "./db/mediaRefs.js";
export * from "./db/users.js";
export * from "./db/userSettings.js";
export * from "./db/idempotency.js";
export * from "./db/hostEvents.js";
export * from "./db/turnFailures.js";
export * from "./db/turnActivity.js";
export * from "./db/loginAttempts.js";
export * from "./db/agents.js";
export * from "./db/services.js";
export * from "./db/schedules.js";
export * from "./db/imageStudio.js";
export * from "./db/mcpTokens.js";
