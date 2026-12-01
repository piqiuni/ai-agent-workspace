import { resolveGatewayCodexBinary } from "../src/codexTerminalPrereq.js";

/**
 * Test-only availability check. Mirrors the Gateway's configured CLI lookup so
 * assertions can branch on a runner that has no Codex CLI installed.
 */
export function gatewayCodexBinary(): string | null {
  return resolveGatewayCodexBinary(process.env.CODEX_HUB_CODEX_BIN || "codex");
}
