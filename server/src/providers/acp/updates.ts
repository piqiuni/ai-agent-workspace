import {
  MAX_ITEM_TEXT,
  bounded,
  text,
} from "./types.js";
import type { AcpSessionState } from "./sessionStore.js";
import {
  appendChunk,
  applyToolCall,
  ensureTurn,
  notify,
  pushTurnPatch,
  sessionSummary,
} from "./projection.js";
import { applyCommands, applyConfigOptions, applyModels } from "./commands.js";
import { applyUsage } from "./projection.js";
import { handleAgentRequest } from "./permissions.js";

export function handleSessionUpdate(
  state: AcpSessionState,
  params: Record<string, unknown>,
): void {
  const update =
    params.update && typeof params.update === "object"
      ? (params.update as Record<string, unknown>)
      : null;
  if (!update) return;
  const kind = text(update.sessionUpdate);
  if (kind === "usage_update") {
    applyUsage(state, update);
    return;
  }
  if (kind === "config_option_update") {
    applyConfigOptions(state, update.configOptions);
    if (update.models) applyModels(state, update.models);
    return;
  }
  if (kind === "models_update" || kind === "available_models_update") {
    applyModels(state, update.models ?? update);
    return;
  }
  if (kind === "available_commands_update") {
    applyCommands(state, update.availableCommands);
    return;
  }
  if (kind === "session_info_update") {
    const title = text(update.title);
    if (title) {
      state.title = title;
      notify(state, "meta", { session: sessionSummary(state) });
    }
    return;
  }
  if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
    const turn = ensureTurn(state);
    if (!turn) return;
    const messageId = text(update.messageId) || "main";
    const content =
      update.content && typeof update.content === "object"
        ? (update.content as Record<string, unknown>)
        : null;
    if (content?.type !== "text") return;
    appendChunk(
      state,
      turn,
      messageId,
      kind === "agent_thought_chunk" ? "reasoning" : "agentMessage",
      text(content.text),
    );
    return;
  }
  if (kind === "tool_call" || kind === "tool_call_update") {
    const turn = ensureTurn(state);
    if (!turn) return;
    applyToolCall(state, turn, update);
    return;
  }
  if (kind === "plan") {
    const turn = ensureTurn(state);
    if (!turn) return;
    const itemId = `${turn.id}:plan`;
    turn.items.set(itemId, {
      id: itemId,
      type: "plan",
      text: bounded(
        Array.isArray(update.entries)
          ? update.entries
              .map((entry) =>
                entry && typeof entry === "object"
                  ? text((entry as Record<string, unknown>).content)
                  : "",
              )
              .filter(Boolean)
              .join("\n")
          : "",
        MAX_ITEM_TEXT,
      ),
      media: [],
      raw: update,
    });
    pushTurnPatch(state, turn);
  }
}

export function attachSession(state: AcpSessionState): void {
  state.adapter.onMessage((message) => {
    if (message.method === "session/update") {
      const params = message.params ?? {};
      if (
        params.sessionId !== undefined &&
        String(params.sessionId) !== state.acpSessionId
      ) {
        return;
      }
      handleSessionUpdate(state, params);
      return;
    }
    if (message.method && message.id !== undefined) {
      handleAgentRequest(state, message);
    }
  });
}
