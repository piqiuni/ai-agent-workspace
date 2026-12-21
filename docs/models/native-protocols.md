# Native Model Protocols

Direct Models supports four endpoint protocols on the Windows Gateway:

| Protocol | Base URL example | Streaming path | Authentication |
| --- | --- | --- | --- |
| `openai-compatible-chat` | `https://api.example.com/v1` | `POST /chat/completions` | Bearer API key |
| `openai-responses` | `https://api.openai.com/v1` | `POST /responses` | Bearer API key |
| `anthropic-messages` | `https://api.anthropic.com/v1` | `POST /messages` | `x-api-key` plus `anthropic-version` |
| `gemini-generate-content` | `https://generativelanguage.googleapis.com/v1beta` | `POST /models/{model}:streamGenerateContent?alt=sse` | `x-goog-api-key` |

Configure the base URL without the operation suffix. Gateway appends only the
operation path above. It rejects redirects, caller-created query parameters,
network-class mismatches, and authentication modes that do not match the
protocol. API keys remain in the Windows credential vault and are placed only
in protocol headers, never in URLs or persisted projections.

## Streaming contract

Each adapter converts its native SSE events into the same bounded canonical
events:

- response start and request ID;
- text and reasoning deltas;
- tool-call ID, name, and argument deltas;
- reported token usage;
- one terminal finish or stable error.

Anthropic `thinking_delta`, OpenAI Responses reasoning-summary deltas, and
Gemini thought parts map to `reasoning_delta`. Gemini function calls have no
provider call ID, so the adapter assigns a per-attempt opaque sequence ID.
Unknown or malformed content fails closed instead of being guessed.

Cancellation aborts the upstream request. Connect, first-event, idle-stream,
and total-attempt deadlines are bounded by the endpoint configuration. Unknown
outcomes are never retried automatically by Direct Chat.

## Capability discovery

Discovery records only capabilities the provider explicitly exposes. Native
SSE transport makes streaming `supported`; tool calling, vision, structured
output, and other per-model capabilities remain `unknown` unless supplied in
the manual model descriptor. A model from Gemini discovery without
`streamGenerateContent` is stored as streaming `unsupported` and rejected by
Direct Chat.

If a provider has no models endpoint, `404`, `405`, or `501` falls back to
manual models without erasing them. Rate limits, authentication failures,
malformed responses, and redirects remain visible errors.

## Mapping boundaries

- Anthropic images accept HTTPS URLs or data-image parts. Its Messages request
  uses a `1024` token ceiling when no assistant default is configured because
  `max_tokens` is mandatory.
- OpenAI Responses maps assistant tool calls to `function_call` input items and
  tool results to `function_call_output`.
- Gemini accepts data-image parts; remote image URLs fail with
  `invalid_request` rather than being converted into an unverified file API
  upload. Gemini tool history is reconstructed from the preceding assistant
  tool-call ID and name.

These are chat transport mappings. Direct Chat still runs with tools disabled;
tool-capable execution must pass through the separately governed Agent Runtime.
