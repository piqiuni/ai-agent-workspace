# Sovrel Relay Core

`@sovrel/relay-core` is the transport-only data plane described by ADR 0039 and
Issue #395. It pairs one Gateway connection with one Mobile connection for an
opaque route ID and forwards binary frames unchanged. It does not parse, log,
persist, retry, or queue application frames.

This package intentionally excludes public accounts, billing, push delivery,
APNs/FCM, route administration UI, and the inner end-to-end encryption
protocol. A deployment supplies policy through `RelayJoinAuthorizer`; mobile
and Gateway still authenticate and encrypt inside the relayed channel.

## Security Boundary

- Production listeners require TLS (`wss://`, minimum TLS 1.2). Plain `ws://`
  is accepted only for an explicit loopback test with
  `allowInsecureLoopback: true`.
- Relay credentials arrive in the first binary JOIN frame, never in a URL
  query. The service does not log route IDs, credentials, frame bytes, or
  application content.
- Route IDs are random route handles, not user, device, or Gateway identities.
- One route has at most one Gateway and one Mobile peer. Duplicate roles are
  rejected without replacing the active peer.
- There is no offline queue. A frame sent while the counterpart is absent
  closes the sender with `counterpart_offline`.
- Frame, control, connection, route, send-queue, and frame-queue limits are
  bounded. A slow receiver is disconnected with `slow_consumer`.
- Native WebSocket ping/pong detects half-open peers. Closing a Gateway
  removes its route and closes its Mobile counterpart.
- Sequence, replay, identity, authorization, and encryption of the application
  channel belong to the inner E2EE protocol and Gateway/mobile implementation.
  Relay does not inspect ciphertext to infer them.

## Wire Contract

Endpoint: `wss://<relay>/relay/v1` (no query string).

The first client frame is binary and all integer fields are unsigned
big-endian:

```text
0..3    ASCII "SRL1"
4       type: 1 = JOIN
5       role: 1 = Gateway, 2 = Mobile
6..7    flags = 0
8       routeIdLength (16..128)
9       reserved = 0
10..11  payloadLength = credentialLength
12...   routeId (ASCII letters, digits, "_" or "-")
...     opaque credential bytes
```

After authorization, Relay sends one binary ACCEPTED frame:

```text
0..11   same header with type=2, routeIdLength=0, payloadLength=24
12..27  16-byte connection UUID
28..31  maxFrameBytes
32..35  maxQueuedBytes
```

Every later client frame must be non-empty binary within `maxFrameBytes`. Relay
forwards it byte-for-byte to the paired role. Text frames and malformed,
trailing, empty, or oversized frames fail closed. Close codes use standard
`1002/1009/1011/1012` plus application codes:

| Code | Meaning |
| ---: | --- |
| 4001 | Join rejected or timed out |
| 4002 | Gateway route already exists |
| 4003 | Mobile joined an unknown route |
| 4004 | Role already attached |
| 4005 | Paired counterpart disconnected or absent |
| 4008 | Slow consumer queue bound exceeded |
| 4009 | Heartbeat timeout |
| 4010 | Route capacity exceeded |
| 4011 | Relay control plane unavailable; mobile retries with backoff |
| 4012 | Live connection revoked, suspended, or key-rotated by account, device, or route policy |

## Embedding

```ts
import { RelayServer, StaticJoinTokenAuthorizer } from "@sovrel/relay-core";

const policy = new StaticJoinTokenAuthorizer([
  { routeId, credential: gatewayToken, roles: ["gateway"] },
  { routeId, credential: mobileToken, roles: ["mobile"] },
]);

const relay = new RelayServer({
  host: "0.0.0.0",
  port: 8787,
  tls: { cert, key },
  authorizer: (request) => policy.authorize(request),
  ready: () => true,
});
const address = await relay.start();
```

`StaticJoinTokenAuthorizer` is for isolated development/tests only. It supports
expiry, role/route binding, SHA-256 hash comparison with `timingSafeEqual`, and
single-use credentials. A public deployment must provide a revocable backed
authorizer through the same hook.

HTTP endpoints on the same listener:

- `GET /healthz`: process liveness.
- `GET /readyz`: deployment readiness callback; returns generic JSON only.
- Programmatic `relay.stats()` returns counts and byte totals without route IDs,
  credentials, addresses, or content.

## Local Run

```powershell
npm ci
npm run typecheck
npm test
```

`NODE_ENV=production` and container runtimes always require `RELAY_CONFIG_FILE`.
The old environment-only development path is disabled unless explicitly opted
in, accepts pre-hashed credentials only and rejects raw token fields:

```powershell
$env:RELAY_DEV_LEGACY_MODE = "1"
$env:RELAY_HOST = "127.0.0.1"
$env:RELAY_PORT = "8787"
$env:RELAY_ALLOW_INSECURE_LOOPBACK = "1"
$env:RELAY_DEV_ROUTES_JSON = '[{"routeId":"replace_with_random_route_123","gatewayCredentialSha256":"<64-lowercase-hex>","mobileCredentialSha256":"<64-lowercase-hex>","credentialMode":"reusable"}]'
npm start
```

For TLS set absolute `RELAY_TLS_CERT_FILE` and `RELAY_TLS_KEY_FILE` and omit
`RELAY_ALLOW_INSECURE_LOOPBACK`; the private key uses the same protected-file
checks as self-host mode. Do not commit real route tokens or key files.

## Self-Host Deployment

Production-oriented self-host packaging lives outside the package so the core
remains transport-only:

- `deploy/relay/Dockerfile` and `deploy/relay/compose.yaml`: non-root,
  read-only container with direct TLS mounts and a loopback health check.
- `deploy/relay/config.example.json`: strict schema with pre-hashed route
  credentials, explicit TLS/loopback mode, limits and `push.mode=disabled`.
- `deploy/relay/Caddyfile.example` / `nginx.conf.example`: native-systemd
  reverse-proxy examples for a loopback-only Relay listener.
- `scripts/relay-route.mjs`: generates distinct Gateway/mobile tokens and the
  hashed config entry without writing secrets to disk.
- `scripts/relay-config.mjs`: validates a config and prints only redacted
  operational summary data.

Set `RELAY_CONFIG_FILE` to run the strict JSON configuration path. It accepts
pre-hashed reusable or single-use route credentials through
`HashedJoinTokenAuthorizer`, logs only redacted structured fields, and refuses
plaintext on non-loopback hosts. Self-host v1 does not configure APNs/FCM and
reports push as unavailable.

See [`docs/relay/self-hosting.md`](../docs/relay/self-hosting.md) for the TLS
boundary, token/certificate rotation, upgrade/rollback and acceptance gates.
The inner E2EE audit and real TLS/deployment checks remain mandatory before
public use.

## Current Limits

- Single-process in-memory routing; horizontal sharding/control-plane
  replication is deliberately outside this issue.
- No account, quota, billing, abuse-control policy store, or push service.
- No TLS certificate automation or reverse-proxy orchestration.
- TLS is transport protection only; inner E2EE remains mandatory for
  production mobile traffic.
