/**
 * Gateway-owned Claude Code interactive terminal (local ConPTY and SSH `-tt`).
 *
 * Composition root: implementation lives under ./providers/claudeTerminal/.
 */

export { ClaudeTerminalError } from "./providers/claudeTerminal/types.js";
export type {
  ClaudeTerminalInputReceipt,
  ClaudeTerminalLaunch,
  ClaudeTerminalPreparationRuntime,
  ClaudeTerminalProcess,
  ClaudeTerminalRuntime,
  RemoteCleanupResult,
  RemoteCleanupStatus,
} from "./providers/claudeTerminal/types.js";
export {
  claudeChildEnvironment,
  sshChildEnvironment,
  writeClaudeTerminalInput,
} from "./providers/claudeTerminal/env.js";
export { prepareClaudeTerminalLaunch } from "./providers/claudeTerminal/prepare.js";
export { remoteCleanupStatus } from "./providers/claudeTerminal/remoteCleanup.js";
export {
  closeClaudeTerminals,
  createOrAttach as openClaudeTerminal,
} from "./providers/claudeTerminal/sessions.js";
export {
  claudeTerminalRouter,
  handleClaudeTerminalUpgrade,
} from "./providers/claudeTerminal/http.js";
