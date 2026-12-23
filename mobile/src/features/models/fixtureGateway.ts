import type {
  MobileModelGatewayClient,
  MobileModelMessage,
  ModelCursor,
  ModelOperationResolution,
  ModelRecoverySnapshot,
  ModelStreamEvent,
  ModelStreamSubscription,
  PublicModelCatalog,
} from './types';

const CATALOG: PublicModelCatalog = {
  models: [
    {
      key: 'windows::gpt-oss:20b',
      endpointId: 'windows-model',
      modelId: 'gpt-oss:20b',
      displayName: 'GPT OSS 20B',
      protocol: 'openai-compatible-chat',
      available: true,
      streaming: 'supported',
      toolCalling: 'supported',
      imageInput: 'unsupported',
    },
    {
      key: 'windows::claude-preview',
      endpointId: 'windows-model',
      modelId: 'claude-preview',
      displayName: 'Claude Preview',
      protocol: 'anthropic-messages',
      available: true,
      streaming: 'supported',
      toolCalling: 'supported',
      imageInput: 'supported',
    },
    {
      key: 'windows::disabled',
      endpointId: 'windows-model',
      modelId: 'disabled',
      displayName: 'Offline model',
      protocol: 'gemini-generate-content',
      available: false,
      streaming: 'unknown',
      toolCalling: 'unknown',
      imageInput: 'unknown',
    },
  ],
  assistants: [
    {
      id: 'assistant-coder',
      displayName: 'Local Coder',
      defaultModelKey: 'windows::gpt-oss:20b',
      defaultModelLabel: 'GPT OSS 20B',
    },
    {
      id: 'assistant-writer',
      displayName: 'Writing Partner',
      defaultModelKey: 'windows::claude-preview',
      defaultModelLabel: 'Claude Preview',
    },
  ],
};

interface FixtureAttempt {
  readonly chatId: string;
  readonly attemptId: string;
  readonly modelLabel: string;
  readonly epoch: string;
  sequence: number;
  state: ModelRecoverySnapshot['attempt']['state'];
  cancelRequested: boolean;
  content: string;
  reasoning: string;
  usage: ModelRecoverySnapshot['attempt']['usage'];
  readonly messages: MobileModelMessage[];
  readonly steps: readonly (
    | { readonly type: 'reasoning'; readonly delta: string }
    | { readonly type: 'text'; readonly delta: string }
  )[];
  stepIndex: number;
  timer: ReturnType<typeof setTimeout> | null;
  onEvent: ((event: ModelStreamEvent) => void) | null;
}

function chunks(value: string): string[] {
  const output: string[] = [];
  for (let index = 0; index < value.length; index += 12) output.push(value.slice(index, index + 12));
  return output;
}

export function createFixtureModelGateway(): MobileModelGatewayClient {
  let chatCounter = 0;
  let attemptCounter = 0;
  const attempts = new Map<string, FixtureAttempt>();
  const prompts = new Map<string, Map<number, string>>();
  const operations = new Map<
    string,
    { readonly state: 'accepted' | 'completed'; readonly resultRef: { readonly kind: string; readonly id: string } }
  >();

  const attemptView = (attempt: FixtureAttempt) => ({
    attemptId: attempt.attemptId,
    state: attempt.state,
    cursor: { epoch: attempt.epoch, sequence: attempt.sequence },
    cancelRequested: attempt.cancelRequested,
    usage: attempt.usage,
    errorCode: null,
  });

  const snapshot = (attempt: FixtureAttempt): ModelRecoverySnapshot => ({
    chatId: attempt.chatId,
    messages: attempt.messages.map((message) => ({ ...message })),
    attempt: attemptView(attempt),
  });

  const emit = (attempt: FixtureAttempt, event: ModelStreamEvent) => {
    attempt.sequence = event.cursor.sequence;
    attempt.onEvent?.(event);
  };

  const clearTimer = (attempt: FixtureAttempt) => {
    if (attempt.timer) clearTimeout(attempt.timer);
    attempt.timer = null;
  };

  const schedule = (attempt: FixtureAttempt) => {
    clearTimer(attempt);
    if (!attempt.onEvent || attempt.state === 'completed' || attempt.state === 'canceled') return;
    attempt.timer = setTimeout(() => {
      attempt.timer = null;
      if (!attempt.onEvent) return;
      const step = attempt.steps[attempt.stepIndex++];
      if (step) {
        const sequence = attempt.sequence + 1;
        if (step.type === 'reasoning') {
          attempt.reasoning += step.delta;
          emit(attempt, {
            type: 'reasoning_delta',
            attemptId: attempt.attemptId,
            cursor: { epoch: attempt.epoch, sequence },
            delta: step.delta,
          });
        } else {
          attempt.content += step.delta;
          const message = attempt.messages.find((entry) => entry.role === 'assistant');
          if (message) {
            Object.assign(message, {
              content: attempt.content,
              reasoning: attempt.reasoning,
            });
          }
          emit(attempt, {
            type: 'text_delta',
            attemptId: attempt.attemptId,
            cursor: { epoch: attempt.epoch, sequence },
            delta: step.delta,
          });
        }
        schedule(attempt);
        return;
      }
      const usage = { inputTokens: 18, outputTokens: 24, totalTokens: 42 };
      attempt.usage = usage;
      emit(attempt, {
        type: 'usage',
        attemptId: attempt.attemptId,
        cursor: { epoch: attempt.epoch, sequence: attempt.sequence + 1 },
        usage,
      });
      attempt.state = 'completed';
      emit(attempt, {
        type: 'finish',
        attemptId: attempt.attemptId,
        cursor: { epoch: attempt.epoch, sequence: attempt.sequence + 1 },
        state: 'completed',
        usage,
        errorCode: null,
      });
    }, 90);
  };

  return {
    async getCatalog() {
      return CATALOG;
    },
    async preparePrompt(input) {
      const existing = prompts.get(input.promptId) ?? new Map<number, string>();
      for (const chunk of input.chunks) {
        const prior = existing.get(chunk.index);
        if (prior !== undefined && prior !== chunk.content) throw new Error('prompt_conflict');
        existing.set(chunk.index, chunk.content);
      }
      prompts.set(input.promptId, existing);
    },
    async createChat(input) {
      chatCounter += 1;
      const chatId = `fixture-chat-${chatCounter}`;
      operations.set(input.operationId, {
        state: 'completed',
        resultRef: { kind: 'model_chat', id: chatId },
      });
      return { chatId };
    },
    async dispatchSend(input) {
      attemptCounter += 1;
      const attemptId = `fixture-attempt-${attemptCounter}`;
      const chunksById = prompts.get(input.promptId);
      const content =
        chunksById === undefined
          ? ''
          : [...chunksById.entries()]
              .sort(([left], [right]) => left - right)
              .map(([, chunk]) => chunk)
              .join('');
      const assistantMessage: MobileModelMessage = {
        id: `message-assistant-${attemptCounter}`,
        role: 'assistant',
        content: '',
        reasoning: '',
        attemptId,
        createdAt: Date.now() + 1,
      };
      const userMessage: MobileModelMessage = {
        id: `message-user-${attemptCounter}`,
        role: 'user',
        content,
        reasoning: '',
        attemptId: null,
        createdAt: Date.now(),
      };
      const reply =
        `Windows is handling this with ${input.modelId}. ` +
        `Prepared a direct response for: ${content.trim()}`;
      const attempt: FixtureAttempt = {
        chatId: input.chatId,
        attemptId,
        modelLabel: input.modelId,
        epoch: `fixture-epoch-${attemptCounter}`,
        sequence: 1,
        state: 'in_flight',
        cancelRequested: false,
        content: '',
        reasoning: '',
        usage: null,
        messages: [userMessage, assistantMessage],
        steps: [
          { type: 'reasoning', delta: 'Planning with the model held on Windows.' },
          ...chunks(reply).map((delta) => ({ type: 'text' as const, delta })),
        ],
        stepIndex: 0,
        timer: null,
        onEvent: null,
      };
      attempts.set(attemptId, attempt);
      operations.set(input.operationId, {
        state: 'accepted',
        resultRef: { kind: 'model_attempt', id: attemptId },
      });
      return { chatId: input.chatId, attemptId };
    },
    async stream(input) {
      const attempt = attempts.get(input.attemptId);
      if (!attempt) throw new Error('missing fixture attempt');
      attempt.onEvent = input.onEvent;
      schedule(attempt);
      return {
        close() {
          clearTimer(attempt);
          attempt.onEvent = null;
        },
      } satisfies ModelStreamSubscription;
    },
    async cancel(input) {
      const attempt = attempts.get(input.attemptId);
      if (!attempt) throw new Error('missing fixture attempt');
      if (attempt.state === 'completed' || attempt.state === 'canceled') return;
      clearTimer(attempt);
      attempt.cancelRequested = true;
      attempt.state = 'canceled';
      emit(attempt, {
        type: 'finish',
        attemptId: attempt.attemptId,
        cursor: { epoch: attempt.epoch, sequence: attempt.sequence + 1 },
        state: 'canceled',
        usage: attempt.usage,
        errorCode: null,
      });
      attempt.onEvent = null;
    },
    async recover(input) {
      const attempt = attempts.get(input.attemptId);
      if (!attempt) throw new Error('missing fixture attempt');
      return snapshot(attempt);
    },
    async resolveOperation(input): Promise<ModelOperationResolution> {
      const operation = operations.get(input.operationId);
      return operation
        ? {
            operationId: input.operationId,
            state: operation.state,
            resultRef: operation.resultRef,
            errorCode: null,
          }
        : {
            operationId: input.operationId,
            state: 'not_seen',
            resultRef: null,
            errorCode: null,
          };
    },
  };
}
