import assert from "node:assert/strict";
import test from "node:test";
import type { PendingRequest } from "../src/rpc/host-connection.js";
import {
  nativeUserInputResult,
  projectUserInputRequest,
  UserInputError,
  validateUserInputResponse,
} from "../src/userInputRequests.js";

function pending(
  method: string,
  params: Record<string, unknown>,
  at = 1_700_000_000_000,
): PendingRequest {
  return {
    id: "hub-request-1",
    method,
    params,
    at,
    hostId: "host-a",
    userId: "user-a",
  };
}

const codexParams = {
  threadId: "thread-a",
  turnId: "turn-a",
  itemId: "item-a",
  isBlocking: true,
  questions: [
    {
      id: "scope",
      header: "Choose scope",
      question: "Which scope should be used?",
      isOther: true,
      isSecret: false,
      options: [
        { label: "Workspace", description: "Only this workspace" },
        { label: "Host", description: "The whole Host" },
      ],
    },
    {
      id: "note",
      header: "Note",
      question: "Anything else?",
      isOther: false,
      isSecret: true,
    },
  ],
};

test("Codex requestUserInput projects into bounded fields", () => {
  const request = projectUserInputRequest(
    pending("item/tool/requestUserInput", codexParams),
    "thread-a",
  );
  assert.ok(request);
  assert.equal(request.schemaVersion, 1);
  assert.equal(request.sessionId, "thread-a");
  assert.equal(request.kind, "form");
  assert.equal(request.fields.length, 2);
  assert.deepEqual(
    request.fields[0]!.options?.map((option) => [option.id, option.label]),
    [["option-1", "Workspace"], ["option-2", "Host"]],
  );
  assert.equal(request.fields[0]!.allowOther, true);
  assert.equal(request.fields[1]!.kind, "text");
  assert.equal(request.fields[1]!.text?.secret, true);
  assert.equal(request.supported, true);
});

test("Codex answers preserve option labels and question ids", () => {
  const request = projectUserInputRequest(
    pending("item/tool/requestUserInput", codexParams),
    "thread-a",
  )!;
  const response = validateUserInputResponse(request, {
    decision: "submit",
    answers: {
      scope: { selectedIds: ["option-2"] },
      note: { text: "Keep this bounded" },
    },
  });
  assert.deepEqual(response.answers, {
    scope: { selectedIds: ["option-2"] },
    note: { text: "Keep this bounded" },
  });
  assert.deepEqual(nativeUserInputResult(request, response), {
    answers: {
      scope: { answers: ["Host"] },
      note: { answers: ["Keep this bounded"] },
    },
  });
});

test("unknown or missing answers fail closed", () => {
  const request = projectUserInputRequest(
    pending("item/tool/requestUserInput", codexParams),
    "thread-a",
  )!;
  assert.throws(
    () =>
      validateUserInputResponse(request, {
        decision: "submit",
        answers: { scope: { selectedIds: ["does-not-exist"] }, note: { text: "x" } },
      }),
    (error: unknown) =>
      error instanceof UserInputError && error.code === "validation_failed",
  );
  assert.throws(
    () =>
      validateUserInputResponse(request, {
        decision: "submit",
        answers: { scope: { selectedIds: ["option-1"] } },
      }),
    (error: unknown) =>
      error instanceof UserInputError && error.code === "validation_failed",
  );
  assert.throws(
    () =>
      validateUserInputResponse(request, {
        decision: "submit",
        answers: {
          scope: { selectedIds: ["option-1"] },
          note: { text: "x" },
          extra: { text: "no" },
        },
      }),
    (error: unknown) =>
      error instanceof UserInputError && error.code === "validation_failed",
  );
});

test("Codex cancellation is reported as unsupported", () => {
  const request = projectUserInputRequest(
    pending("item/tool/requestUserInput", codexParams),
    "thread-a",
  )!;
  const response = validateUserInputResponse(request, { decision: "cancel" });
  assert.throws(
    () => nativeUserInputResult(request, response),
    (error: unknown) =>
      error instanceof UserInputError && error.code === "unsupported_cancel",
  );
});

test("MCP elicitation form projects supported primitives", () => {
  const request = projectUserInputRequest(
    pending("mcpServer/elicitation/request", {
      threadId: "thread-a",
      turnId: "turn-a",
      serverName: "deploy",
      mode: "form",
      message: "Choose deployment options",
      requestedSchema: {
        type: "object",
        properties: {
          environment: {
            type: "string",
            title: "Environment",
            enum: ["staging", "production"],
          },
          confirm: {
            type: "boolean",
            title: "Confirm",
            default: false,
          },
          replicas: {
            type: "integer",
            title: "Replicas",
            minimum: 1,
            maximum: 5,
          },
          regions: {
            type: "array",
            title: "Regions",
            items: { type: "string", enum: ["us", "eu"] },
            minItems: 1,
          },
        },
        required: ["environment", "confirm"],
      },
    }),
    "thread-a",
  );
  assert.ok(request);
  assert.equal(request.kind, "form");
  assert.equal(request.supported, true);
  assert.deepEqual(
    request.fields.map((field) => [field.id, field.kind]),
    [
      ["environment", "select"],
      ["confirm", "confirm"],
      ["replicas", "text"],
      ["regions", "multiselect"],
    ],
  );
  assert.equal(request.fields[2]!.text?.valueType, "number");

  const response = validateUserInputResponse(request, {
    decision: "submit",
    answers: {
      environment: { selectedIds: ["production"] },
      confirm: { confirmed: true },
      replicas: { text: "3" },
      regions: { selectedIds: ["eu", "us"] },
    },
  });
  assert.deepEqual(nativeUserInputResult(request, response), {
    action: "accept",
    content: {
      environment: "production",
      confirm: true,
      replicas: 3,
      regions: ["eu", "us"],
    },
    _meta: null,
  });
  assert.deepEqual(
    nativeUserInputResult(request, {
      requestId: request.requestId,
      decision: "cancel",
      answers: {},
    }),
    { action: "cancel", content: null, _meta: null },
  );
});

test("unsupported MCP URL and unknown schemas are visible but not submittable", () => {
  const urlRequest = projectUserInputRequest(
    pending("mcpServer/elicitation/request", {
      threadId: "thread-a",
      serverName: "oauth",
      mode: "url",
      message: "Open the provider page",
      url: "https://example.invalid/oauth",
    }),
    "thread-a",
  );
  assert.ok(urlRequest);
  assert.equal(urlRequest.supported, false);
  assert.equal(urlRequest.fields.length, 0);

  const unknown = projectUserInputRequest(
    pending("mcpServer/elicitation/request", {
      threadId: "thread-a",
      serverName: "custom",
      mode: "form",
      message: "Nested object",
      requestedSchema: {
        type: "object",
        properties: {
          nested: { type: "object", properties: {} },
        },
      },
    }),
    "thread-a",
  );
  assert.ok(unknown);
  assert.equal(unknown.supported, false);
  assert.throws(
    () =>
      validateUserInputResponse(unknown, {
        decision: "submit",
        answers: {},
      }),
    (error: unknown) =>
      error instanceof UserInputError && error.code === "unsupported_schema",
  );
});

test("expired requests are stale before any upstream write", () => {
  const request = projectUserInputRequest(
    pending(
      "item/tool/requestUserInput",
      { ...codexParams, autoResolutionMs: 1_000 },
      1_000,
    ),
    "thread-a",
  )!;
  assert.equal(request.expiresAt, 2_000);
  assert.throws(
    () =>
      validateUserInputResponse(request, {
        decision: "submit",
        answers: {
          scope: { selectedIds: ["option-1"] },
          note: { text: "late" },
        },
      }, 2_001),
    (error: unknown) =>
      error instanceof UserInputError && error.code === "stale",
  );
});
