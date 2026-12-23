import { MobileModelDomainError } from "./errors.js";
import {
  MOBILE_MODEL_CHUNK_CHARS,
  MOBILE_MODEL_PROMPT_MAX_CHARS,
  MOBILE_MODEL_PROMPT_MAX_CHUNKS,
} from "./limits.js";
import type {
  MobileModelPromptChunkInput,
  MobileModelPromptStore,
} from "./types.js";

const DEFAULT_MAX_PROMPTS_PER_USER = 16;
const DEFAULT_MAX_PROMPTS_TOTAL = 256;
const DEFAULT_PROMPT_TTL_MS = 10 * 60 * 1000;

interface StagedPrompt {
  readonly promptId: string;
  readonly totalChunks: number;
  readonly chunks: Map<number, string>;
  chars: number;
  updatedAt: number;
}

export interface InMemoryMobileModelPromptStoreOptions {
  readonly now?: () => number;
  readonly maxPromptsPerUser?: number;
  readonly maxPromptsTotal?: number;
  readonly ttlMs?: number;
}

export class InMemoryMobileModelPromptStore implements MobileModelPromptStore {
  private readonly now: () => number;
  private readonly maxPromptsPerUser: number;
  private readonly maxPromptsTotal: number;
  private readonly ttlMs: number;
  private readonly users = new Map<string, Map<string, StagedPrompt>>();
  private totalPrompts = 0;

  constructor(options: InMemoryMobileModelPromptStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxPromptsPerUser = positiveLimit(
      options.maxPromptsPerUser ?? DEFAULT_MAX_PROMPTS_PER_USER,
      "maxPromptsPerUser",
    );
    this.maxPromptsTotal = positiveLimit(
      options.maxPromptsTotal ?? DEFAULT_MAX_PROMPTS_TOTAL,
      "maxPromptsTotal",
    );
    this.ttlMs = positiveLimit(options.ttlMs ?? DEFAULT_PROMPT_TTL_MS, "ttlMs");
  }

  append(userId: string, input: MobileModelPromptChunkInput): void {
    const now = this.now();
    this.pruneAll(now);
    validateChunk(input);
    let prompts = this.users.get(userId);
    if (!prompts) {
      prompts = new Map();
      this.users.set(userId, prompts);
    }
    const existing = prompts.get(input.promptId);
    if (!existing) {
      if (prompts.size >= this.maxPromptsPerUser || this.totalPrompts >= this.maxPromptsTotal) {
        throw new MobileModelDomainError(
          "prompt_capacity",
          "mobile.error.model_prompt_capacity",
        );
      }
      prompts.set(input.promptId, {
        promptId: input.promptId,
        totalChunks: input.totalChunks,
        chunks: new Map([[input.index, input.content]]),
        chars: input.content.length,
        updatedAt: now,
      });
      this.totalPrompts += 1;
      return;
    }
    if (existing.totalChunks !== input.totalChunks) {
      throw new MobileModelDomainError(
        "prompt_conflict",
        "mobile.error.model_prompt_conflict",
      );
    }
    const prior = existing.chunks.get(input.index);
    if (prior !== undefined) {
      if (prior !== input.content) {
        throw new MobileModelDomainError(
          "prompt_conflict",
          "mobile.error.model_prompt_conflict",
        );
      }
      existing.updatedAt = now;
      return;
    }
    if (existing.chars + input.content.length > MOBILE_MODEL_PROMPT_MAX_CHARS) {
      throw new MobileModelDomainError("prompt_invalid", "mobile.error.model_prompt_invalid");
    }
    existing.chunks.set(input.index, input.content);
    existing.chars += input.content.length;
    existing.updatedAt = now;
  }

  assemble(userId: string, promptId: string): string {
    const now = this.now();
    this.pruneAll(now);
    const prompt = this.users.get(userId)?.get(promptId);
    if (!prompt) {
      throw new MobileModelDomainError("prompt_missing", "mobile.error.model_prompt_missing");
    }
    let content = "";
    for (let index = 0; index < prompt.totalChunks; index += 1) {
      const chunk = prompt.chunks.get(index);
      if (chunk === undefined) {
        throw new MobileModelDomainError(
          "prompt_invalid",
          "mobile.error.model_prompt_incomplete",
        );
      }
      content += chunk;
    }
    if (content.length === 0 || content.length > MOBILE_MODEL_PROMPT_MAX_CHARS) {
      throw new MobileModelDomainError("prompt_invalid", "mobile.error.model_prompt_invalid");
    }
    prompt.updatedAt = now;
    return content;
  }

  remove(userId: string, promptId: string): void {
    const prompts = this.users.get(userId);
    if (!prompts || !prompts.delete(promptId)) return;
    this.totalPrompts = Math.max(0, this.totalPrompts - 1);
    if (prompts.size === 0) this.users.delete(userId);
  }

  dispose(): void {
    this.users.clear();
    this.totalPrompts = 0;
  }

  private pruneAll(now: number): void {
    for (const [userId, prompts] of this.users) {
      for (const [promptId, prompt] of prompts) {
        if (now - prompt.updatedAt >= this.ttlMs) {
          prompts.delete(promptId);
          this.totalPrompts = Math.max(0, this.totalPrompts - 1);
        }
      }
      if (prompts.size === 0) this.users.delete(userId);
    }
  }
}

function validateChunk(input: MobileModelPromptChunkInput): void {
  if (
    !input.promptId ||
    input.promptId.length > 128 ||
    !Number.isSafeInteger(input.totalChunks) ||
    input.totalChunks < 1 ||
    input.totalChunks > MOBILE_MODEL_PROMPT_MAX_CHUNKS ||
    !Number.isSafeInteger(input.index) ||
    input.index < 0 ||
    input.index >= input.totalChunks ||
    typeof input.content !== "string" ||
    input.content.length < 1 ||
    input.content.length > MOBILE_MODEL_CHUNK_CHARS
  ) {
    throw new MobileModelDomainError("prompt_invalid", "mobile.error.model_prompt_invalid");
  }
}

function positiveLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}
