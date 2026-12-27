import {
  MAX_COMMANDS,
  MAX_CONFIG_OPTIONS,
  type AcpAvailableCommand,
  type AcpConfigOption,
  text,
} from "./types.js";
import { notify } from "./projection.js";
import { acpSessionFor, type AcpSessionState } from "./sessionStore.js";

export interface AcpAvailableModel {
  modelId: string;
  name: string;
  description: string | null;
}

export interface AcpModelsMetadata {
  availableModels: AcpAvailableModel[];
  currentModelId: string | null;
}

const sessionModelsMap = new WeakMap<AcpSessionState, AcpModelsMetadata>();

export function getAcpSessionModels(state: AcpSessionState): AcpModelsMetadata {
  return sessionModelsMap.get(state) ?? { availableModels: [], currentModelId: null };
}

export function applyModels(state: AcpSessionState, rawModels: unknown): void {
  if (!rawModels || typeof rawModels !== "object" || Array.isArray(rawModels)) return;
  const rec = rawModels as Record<string, unknown>;
  const list = Array.isArray(rec.availableModels)
    ? rec.availableModels
    : Array.isArray(rec.available_models)
      ? rec.available_models
      : [];
  const availableModels: AcpAvailableModel[] = [];
  const seen = new Set<string>();
  for (const entry of list.slice(0, MAX_CONFIG_OPTIONS * 4)) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const modelId = text(item.modelId) || text(item.model_id) || text(item.id);
    if (!modelId || seen.has(modelId)) continue;
    seen.add(modelId);
    availableModels.push({
      modelId,
      name: text(item.name) || text(item.displayName) || modelId,
      description: text(item.description) || null,
    });
  }
  const currentModelId =
    text(rec.currentModelId) || text(rec.current_model_id) || null;
  if (availableModels.length === 0 && !currentModelId) return;
  const prev = getAcpSessionModels(state);
  const next: AcpModelsMetadata = {
    availableModels: availableModels.length > 0 ? availableModels : prev.availableModels,
    currentModelId: currentModelId ?? prev.currentModelId,
  };
  sessionModelsMap.set(state, next);
  notify(state, "models", next);
}

export async function syncAcpPromptConfig(
  userId: string,
  hostId: string,
  canonicalId: string,
  desired: { model?: string | null; effort?: string | null; mode?: string | null },
  setConfigFn: (
    userId: string,
    hostId: string,
    canonicalId: string,
    configId: string,
    value: string | boolean,
  ) => Promise<AcpConfigOption[]>,
): Promise<void> {
  const state = acpSessionFor(userId, hostId, canonicalId);
  if (!state) return;
  const model = typeof desired.model === "string" ? desired.model.trim() : "";
  const effort = typeof desired.effort === "string" ? desired.effort.trim().toLowerCase() : "";
  const mode = typeof desired.mode === "string" ? desired.mode.trim().toLowerCase() : "";

  if (model) {
    const modelOpt = state.configOptions.find((opt) => isAcpModelOption(opt) && opt.type === "select");
    if (modelOpt && modelOpt.options?.some((o) => o.value === model)) {
      if (modelOpt.currentValue !== model) {
        await setConfigFn(userId, hostId, canonicalId, modelOpt.id, model).catch(() => undefined);
      }
    } else {
      const meta = getAcpSessionModels(state);
      if (
        meta.availableModels.some((m) => m.modelId === model) &&
        meta.currentModelId !== model
      ) {
        await state.adapter
          .request("session/set_model", { sessionId: state.acpSessionId, modelId: model }, 15_000)
          .then(() => {
            sessionModelsMap.set(state, { ...meta, currentModelId: model });
          })
          .catch(() => undefined);
      }
    }
  }

  if (effort) {
    const effortOpt = state.configOptions.find((opt) => isAcpThinkingOption(opt) && opt.type === "select");
    const matched = effortOpt?.options?.find((o) => o.value.toLowerCase() === effort);
    if (effortOpt && matched && effortOpt.currentValue !== matched.value) {
      await setConfigFn(userId, hostId, canonicalId, effortOpt.id, matched.value).catch(() => undefined);
    }
  }

  if (mode) {
    const modeOpt = state.configOptions.find(
      (opt) => (opt.category === "mode" || opt.id.toLowerCase() === "mode") && opt.type === "select",
    );
    const matched = modeOpt?.options?.find((o) => o.value.toLowerCase() === mode);
    if (modeOpt && matched && modeOpt.currentValue !== matched.value) {
      await setConfigFn(userId, hostId, canonicalId, modeOpt.id, matched.value).catch(() => undefined);
    }
  }
}

const THINKING_ID_RE = /^(?:thought_level|thinking_level|thinking|reasoning_effort|reasoning)$/i;

export function isAcpModelOption(option: Pick<AcpConfigOption, "id" | "category">): boolean {
  return option.category === "model" || option.id.toLowerCase() === "model";
}

export function isAcpThinkingOption(option: Pick<AcpConfigOption, "id" | "category">): boolean {
  return (
    option.category === "thought_level" ||
    option.category === "thinking_level" ||
    THINKING_ID_RE.test(option.id)
  );
}

function activeModelValue(options: readonly AcpConfigOption[]): string | null {
  const modelOption = options.find(isAcpModelOption);
  return modelOption && typeof modelOption.currentValue === "string" && modelOption.currentValue
    ? modelOption.currentValue
    : null;
}

/**
 * Clears or re-normalizes stale thinking-level metadata when switching models
 * so a previous model's thinking option ID never breaks subsequent ACP turns.
 */
export function resetStaleAcpThinkingOptions(
  previousOptions: readonly AcpConfigOption[],
  nextOptions: readonly AcpConfigOption[],
  options: { forceReset?: boolean } = {},
): { configOptions: AcpConfigOption[]; thinkingReset: boolean } {
  const prevModel = activeModelValue(previousOptions);
  const nextModel = activeModelValue(nextOptions);
  const modelChanged =
    Boolean(options.forceReset) || (prevModel !== null && nextModel !== null && prevModel !== nextModel);
  if (!modelChanged) {
    return { configOptions: [...nextOptions], thinkingReset: false };
  }
  let thinkingReset = false;
  const sanitized: AcpConfigOption[] = [];
  for (const option of nextOptions) {
    if (!isAcpThinkingOption(option)) {
      sanitized.push(option);
      continue;
    }
    if (option.type !== "select") {
      thinkingReset = true;
      continue;
    }
    const choices = option.options ?? [];
    if (choices.length === 0) {
      thinkingReset = true;
      continue;
    }
    const current = typeof option.currentValue === "string" ? option.currentValue : "";
    const stillValid = choices.some((entry) => entry.value === current);
    if (!stillValid) {
      thinkingReset = true;
      sanitized.push({
        ...option,
        currentValue: "",
      });
    } else {
      sanitized.push(option);
    }
  }
  return { configOptions: sanitized, thinkingReset };
}

export function applyConfigOptions(
  state: AcpSessionState,
  values: unknown,
  meta: { forceThinkingReset?: boolean } = {},
): void {
  if (!Array.isArray(values)) return;
  const options: AcpConfigOption[] = [];
  for (const entry of values.slice(0, MAX_CONFIG_OPTIONS)) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const id = text(record.id);
    const type = record.type === "boolean" ? "boolean" : "select";
    if (!id) continue;
    const rawOptions = Array.isArray(record.options) ? record.options : [];
    const flat: Array<{ value: string; name: string; description: string | null }> = [];
    for (const option of rawOptions) {
      if (!option || typeof option !== "object") continue;
      const optionRecord = option as Record<string, unknown>;
      if (Array.isArray(optionRecord.options)) {
        for (const nested of optionRecord.options) {
          if (!nested || typeof nested !== "object") continue;
          const nestedRecord = nested as Record<string, unknown>;
          flat.push({
            value: text(nestedRecord.value),
            name: text(nestedRecord.name),
            description: text(nestedRecord.description) || null,
          });
        }
      } else {
        flat.push({
          value: text(optionRecord.value),
          name: text(optionRecord.name),
          description: text(optionRecord.description) || null,
        });
      }
    }
    options.push({
      id,
      name: text(record.name) || id,
      description: text(record.description) || null,
      category: text(record.category) || null,
      type,
      currentValue:
        type === "boolean" ? record.currentValue === true : text(record.currentValue),
      options: type === "select" ? flat.filter((entry) => entry.value) : null,
    });
  }
  const { configOptions, thinkingReset } = resetStaleAcpThinkingOptions(
    state.configOptions,
    options,
    { forceReset: meta.forceThinkingReset },
  );
  state.configOptions = configOptions;
  notify(
    state,
    "config",
    thinkingReset ? { configOptions, thinkingReset: true } : { configOptions },
  );
}

export function applyCommands(state: AcpSessionState, values: unknown): void {
  if (!Array.isArray(values)) return;
  const commands: AcpAvailableCommand[] = [];
  for (const entry of values.slice(0, MAX_COMMANDS)) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const name = text(record.name);
    if (!name) continue;
    const input =
      record.input && typeof record.input === "object"
        ? (record.input as Record<string, unknown>)
        : null;
    commands.push({
      name,
      description: text(record.description),
      hint: input ? text(input.hint) || null : null,
    });
  }
  state.availableCommands = commands;
  notify(state, "commands", { availableCommands: commands });
}
