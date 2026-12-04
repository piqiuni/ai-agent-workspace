import {
  MAX_COMMANDS,
  MAX_CONFIG_OPTIONS,
  type AcpAvailableCommand,
  type AcpConfigOption,
  text,
} from "./types.js";
import { notify } from "./projection.js";
import type { AcpSessionState } from "./sessionStore.js";

export function applyConfigOptions(state: AcpSessionState, values: unknown): void {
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
  state.configOptions = options;
  notify(state, "config", { configOptions: options });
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
