# @sovrel/mobile-contracts

Pure TypeScript contracts for `mobile-protocol-v1` from ADR 0038 and the
device/transport boundary in ADR 0039. The source package has no runtime
dependencies and imports neither DOM APIs nor Node.js built-ins.

## Scope

- Protocol constants, hard/default limits, UUID and namespaced-name formats.
- Strict JSON parser with duplicate-key, BOM, lone-surrogate, control-string,
  non-finite-number, size and nesting rejection.
- Types and runtime validators for `hello`, `welcome`, capability descriptors,
  requests, responses/errors, operation receipts, subscriptions, stream
  cursors/events/acks and resynchronization.
- Write-safety helpers. Only `not_seen` may be sent again with the same
  `operationId`; receipts always say `safeToResendSameOperationId: false`.
- 64-byte attachment transfer frame encoder/decoder and a bounded `u32be`
  length-prefix byte-stream decoder.
- Deterministic golden fixtures and hostile-input tests under `test/`.

## Parser boundary

`parseStrictJson` accepts a JavaScript string. A byte transport must first
decode bytes as strict UTF-8 (`fatal` decoding), then call this parser.
`TextDecoder` is intentionally not used in this package because it is not part
of ECMAScript and is not uniformly available in every React Native runtime.
The parser still rejects BOM, duplicate keys (including escaped-equivalent
keys), invalid escapes, lone UTF-16 surrogates, raw control characters and
trailing data.

This package does not implement RFC 8785 canonical number serialization,
cryptography, hashing, transport encryption or business method schemas.
Gateway/service adapters own those boundaries.

## Usage

```ts
import {
  parseStrictJson,
  parseProtocolMessage,
  validateRequestForCapability,
} from "@sovrel/mobile-contracts";

const value = parseStrictJson('{"v":1,"type":"hello", ...}');
const message = parseProtocolMessage(value);
```

For byte-stream transports:

```ts
const framed = encodeLengthPrefixedMessage(ascendingProtocolBytes);
const decoder = new LengthPrefixedMessageDecoder();
for (const chunk of transportChunks) {
  for (const message of decoder.push(chunk)) handle(message);
}
decoder.finish();
```

Attachment payloads use the fixed 64-byte header in `binary-frame.ts`.
Callers calculate SHA-256 before encoding; this package only verifies that the
provided digest has exactly 32 bytes and preserves all header fields during
round-trip. Unexpected reserved bits, versions, sizes, truncation and trailing
bytes are rejected.

## Verification

```powershell
npm install
npm run check
```

`npm run check` runs source/tests typecheck, Node contract tests and the ESM
declaration/JavaScript build.
