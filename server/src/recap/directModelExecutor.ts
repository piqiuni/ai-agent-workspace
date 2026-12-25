import type { DatabaseSync } from "node:sqlite";
import { db as coreDb } from "../db/core.js";
import { SqliteModelEndpointRepository } from "../db/modelGatewayRepository.js";
import { ensureModelGatewaySchema } from "../db/modelGatewaySchema.js";
import { VaultEndpointResolver, type AddressLookup } from "../modelGateway/chat/endpointResolver.js";
import { ModelProtocolAdapterRouter } from "../modelGateway/chat/modelProtocolAdapter.js";
import { NativeProtocolModelAdapter } from "../modelGateway/providers/nativeProtocolAdapter.js";
import { OpenAICompatibleAdapter } from "../modelGateway/providers/openaiCompatible.js";
import { redactSensitiveText } from "../sessions/redaction.js";
import {
  listSafeDirectModelEndpoints,
  validateDirectModelExecutorConfig,
  type DirectModelValidationIssue,
  type DirectModelValidationResult,
  type SafeDirectModelEndpoint,
} from "./directModelConfig.js";
import {
  buildDeterministicMicroSummary,
  buildRecapSynthesisPrompt,
  type RecapExecutor,
  type RecapMicroSummaryInput,
  type RecapSynthesisInput,
  type RecapSynthesisResult,
} from "./executor.js";
import { stripRecapMarkers } from "./markdown.js";
import type {
  RecapDirectModelSettings,
  RecapExecutorDescriptor,
  RecapExecutorUsage,
  RecapMicroSummary,
  RecapModelCallUsage,
} from "./store.js";
import { RecapDomainError } from "./types.js";

export {
  listSafeDirectModelEndpoints,
  validateDirectModelExecutorConfig,
  type DirectModelValidationIssue,
  type DirectModelValidationResult,
  type SafeDirectModelEndpoint,
};

export interface ModelChatInvocationRequest {
  userId: string;
  endpointId: string;
  modelId: string;
  systemPrompt?: string;
  userPrompt: string;
  maxOutputTokens?: number;
  temperature?: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface ModelChatInvocationResult {
  text: string;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  durationMs: number;
}

export type ModelChatInvoker = (request: ModelChatInvocationRequest) => Promise<ModelChatInvocationResult>;

export interface DirectModelRecapExecutorOptions {
  database?: DatabaseSync;
  invoker?: ModelChatInvoker;
  lookup?: AddressLookup;
  getMasterSecret?: () => Buffer;
  now?: () => number;
}

export function createDefaultModelChatInvoker(options: {
  database?: DatabaseSync;
  lookup?: AddressLookup;
  getMasterSecret?: () => Buffer;
  now?: () => number;
} = {}): ModelChatInvoker {
  const database = options.database ?? coreDb;
  const nowFn = options.now ?? (() => Date.now());
  ensureModelGatewaySchema(database);
  const endpointRepository = new SqliteModelEndpointRepository(database);
  const resolver = new VaultEndpointResolver({
    repository: endpointRepository,
    getMasterSecret: options.getMasterSecret,
    lookup: options.lookup,
  });
  const router = new ModelProtocolAdapterRouter(
    endpointRepository,
    new OpenAICompatibleAdapter({ resolver, now: nowFn }),
    new NativeProtocolModelAdapter({ resolver, now: nowFn }),
  );

  return async (request: ModelChatInvocationRequest): Promise<ModelChatInvocationResult> => {
    const endpoint = endpointRepository.getEndpoint(request.userId, request.endpointId);
    if (!endpoint || !endpoint.enabled) {
      throw new RecapDomainError("endpoint_unavailable", "Configured Direct Model endpoint is unavailable", 404);
    }
    const controller = new AbortController();
    const startedAt = nowFn();
    const timer = setTimeout(() => controller.abort(new Error("timeout")), request.timeoutMs);
    const onExternalAbort = (): void => controller.abort(request.signal?.reason);
    request.signal?.addEventListener("abort", onExternalAbort, { once: true });

    let text = "";
    let promptTokens: number | null = null;
    let completionTokens: number | null = null;
    let totalTokens: number | null = null;
    let finished = false;

    try {
      const messages = [
        ...(request.systemPrompt ? [{ role: "system" as const, content: request.systemPrompt }] : []),
        { role: "user" as const, content: request.userPrompt },
      ];
      for await (const event of router.streamChat({
        userId: request.userId,
        endpointId: request.endpointId,
        modelId: request.modelId,
        messages,
        maxOutputTokens: request.maxOutputTokens,
        temperature: request.temperature,
        includeUsage: true,
        signal: controller.signal,
      })) {
        if (event.type === "text_delta") {
          text += event.text;
        } else if (event.type === "usage") {
          promptTokens = event.usage.inputTokens ?? promptTokens;
          completionTokens = event.usage.outputTokens ?? completionTokens;
          totalTokens = event.usage.totalTokens ?? totalTokens;
        } else if (event.type === "finish") {
          finished = true;
          if (event.usage) {
            promptTokens = event.usage.inputTokens ?? promptTokens;
            completionTokens = event.usage.outputTokens ?? completionTokens;
            totalTokens = event.usage.totalTokens ?? totalTokens;
          }
        } else if (event.type === "error") {
          throw new RecapDomainError("direct_model_error", `Direct Model call failed (${event.code})`, 502);
        }
      }
      if (!finished && !text.trim()) {
        throw new RecapDomainError("direct_model_incomplete", "Direct Model stream ended before completing", 502);
      }
      return {
        text,
        promptTokens,
        completionTokens,
        totalTokens: totalTokens ?? (promptTokens !== null || completionTokens !== null
          ? (promptTokens ?? 0) + (completionTokens ?? 0)
          : null),
        durationMs: Math.max(0, nowFn() - startedAt),
      };
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onExternalAbort);
    }
  };
}

export function aggregateExecutorUsage(
  calls: readonly RecapModelCallUsage[],
  meta: { endpointId: string | null; model: string | null; microModel: string | null; synthesisModel: string | null },
): RecapExecutorUsage {
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let durationMs = 0;
  for (const call of calls) {
    const p = call.promptTokens ?? 0;
    const c = call.completionTokens ?? 0;
    promptTokens += p;
    completionTokens += c;
    totalTokens += call.totalTokens ?? (p + c);
    durationMs += Math.max(0, call.durationMs);
  }
  return { ...meta, promptTokens, completionTokens, totalTokens, durationMs, calls: [...calls] };
}

function buildMicroPrompt(input: RecapMicroSummaryInput): string {
  const lines: string[] = [
    "Summarize this session in 1-2 concise sentences focused on outcome, decisions, and follow-ups.",
    `Title: ${redactSensitiveText(input.session.title || input.session.sessionId, 160)}`,
    `Provider: ${input.session.provider} | Host: ${redactSensitiveText(input.session.hostName, 80)}`,
    "",
  ];
  let chars = 0;
  for (const turn of input.session.turns) {
    for (const item of turn.items) {
      if (!item.text) continue;
      const clean = redactSensitiveText(item.text, 400).replace(/\s+/g, " ").trim();
      if (!clean) continue;
      const entry = `[${item.role ?? item.type}] ${clean}`;
      if (chars + entry.length > 6000) break;
      lines.push(entry);
      chars += entry.length;
    }
  }
  return lines.join("\n");
}

function validationErrorStatus(issues: DirectModelValidationIssue[]): number {
  if (issues.some((i) => i.code === "endpoint_not_found")) return 404;
  if (issues.some((i) => i.code === "endpoint_disabled" || i.code === "credential_missing" || i.code === "model_not_available")) return 409;
  return 400;
}

export class DirectModelRecapExecutor implements RecapExecutor {
  private readonly database: DatabaseSync;
  private readonly invoker: ModelChatInvoker;
  private readonly nowFn: () => number;

  constructor(options: DirectModelRecapExecutorOptions = {}) {
    this.database = options.database ?? coreDb;
    this.nowFn = options.now ?? (() => Date.now());
    this.invoker = options.invoker ?? createDefaultModelChatInvoker({
      database: this.database,
      lookup: options.lookup,
      getMasterSecret: options.getMasterSecret,
      now: this.nowFn,
    });
  }

  private assertConfig(userId: string, config: RecapDirectModelSettings | null | undefined) {
    const check = validateDirectModelExecutorConfig(userId, config, { database: this.database });
    if (!check.available || !check.micro || !check.synthesis) {
      const first = check.errors[0];
      throw new RecapDomainError(
        first?.code ?? "direct_model_unavailable",
        first?.message ?? "Direct Model executor configuration is invalid",
        validationErrorStatus(check.errors),
      );
    }
    return { micro: check.micro, synthesis: check.synthesis };
  }

  async summarizeSessionMicro(
    input: RecapMicroSummaryInput & { onUsage?: (usage: RecapModelCallUsage) => void },
  ): Promise<RecapMicroSummary> {
    const resolved = this.assertConfig(input.userId, input.settings.directModel);
    const baseline = buildDeterministicMicroSummary(input.session, input.lastTurnDigest);
    const startedAt = this.nowFn();
    const response = await this.invoker({
      userId: input.userId,
      endpointId: resolved.micro.endpointId,
      modelId: resolved.micro.modelId,
      systemPrompt: "You summarize engineering sessions concisely and factually without inventing facts.",
      userPrompt: buildMicroPrompt(input),
      maxOutputTokens: 320,
      temperature: 0.2,
      timeoutMs: Math.min(input.settings.timeoutMs, 60_000),
    });
    const callUsage: RecapModelCallUsage = {
      stage: "micro",
      endpointId: resolved.micro.endpointId,
      model: resolved.micro.modelId,
      promptTokens: response.promptTokens,
      completionTokens: response.completionTokens,
      totalTokens: response.totalTokens,
      durationMs: response.durationMs ?? Math.max(0, this.nowFn() - startedAt),
    };
    input.onUsage?.(callUsage);
    return { ...baseline, summary: redactSensitiveText(response.text.trim(), 480) || baseline.summary };
  }

  async synthesizeRecap(
    input: RecapSynthesisInput & { onUsage?: (usage: RecapModelCallUsage) => void },
  ): Promise<RecapSynthesisResult> {
    const resolved = this.assertConfig(input.userId, input.settings.directModel);
    const startedAt = this.nowFn();
    const baseExecutor: RecapExecutorDescriptor = {
      kind: "direct-model",
      hostId: null,
      provider: "direct-model",
      endpointId: resolved.synthesis.endpointId,
      model: resolved.synthesis.modelId,
      microModel: resolved.micro.modelId,
      synthesisModel: resolved.synthesis.modelId,
      effort: null,
      readOnly: true,
      sessionId: null,
    };

    try {
      const response = await this.invoker({
        userId: input.userId,
        endpointId: resolved.synthesis.endpointId,
        modelId: resolved.synthesis.modelId,
        systemPrompt: "Return ONLY the Markdown body for a read-only daily engineering recap. No frontmatter, no HTML region comments.",
        userPrompt: buildRecapSynthesisPrompt(input),
        maxOutputTokens: 2048,
        temperature: 0.2,
        timeoutMs: input.settings.timeoutMs,
      });
      const callUsage: RecapModelCallUsage = {
        stage: "synthesis",
        endpointId: resolved.synthesis.endpointId,
        model: resolved.synthesis.modelId,
        promptTokens: response.promptTokens,
        completionTokens: response.completionTokens,
        totalTokens: response.totalTokens,
        durationMs: response.durationMs ?? Math.max(0, this.nowFn() - startedAt),
      };
      input.onUsage?.(callUsage);
      const usage = aggregateExecutorUsage([callUsage], {
        endpointId: resolved.synthesis.endpointId,
        model: resolved.synthesis.modelId,
        microModel: resolved.micro.modelId,
        synthesisModel: resolved.synthesis.modelId,
      });
      return {
        markdown: stripRecapMarkers(redactSensitiveText(response.text.trim())),
        executor: { ...baseExecutor, usage },
        sessionId: null,
        outcome: "succeeded",
      };
    } catch (error) {
      const message = redactSensitiveText(error instanceof Error ? error.message : "Direct Model recap failed", 300);
      if (/timed?\s*out|abort|disconnect|closed/i.test(message)) {
        return { markdown: "", executor: baseExecutor, sessionId: null, outcome: "unknown", error: message };
      }
      if (error instanceof RecapDomainError) throw error;
      throw new RecapDomainError("direct_model_failed", message, 502);
    }
  }
}

export function createDirectModelRecapExecutor(options?: DirectModelRecapExecutorOptions): RecapExecutor {
  return new DirectModelRecapExecutor(options);
}
