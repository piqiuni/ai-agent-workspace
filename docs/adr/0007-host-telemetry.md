# ADR 0007: Gateway-Owned Host Telemetry

- Status: Accepted
- Date: 2026-11-29
- Scope: WP4.4 Host resource display

## Context

The Windows App is the control plane for local and SSH development Hosts. The
UI needs enough CPU, memory, and disk information to help a person choose a
machine, but telemetry must not expose SSH credentials or require a second
daemon on every development machine.

## Decision

1. The Gateway owns telemetry collection and caching. Browser and mobile
   clients call `GET /api/hosts/:id/telemetry`; they never execute host
   commands or receive SSH key paths.
2. Local Hosts use the Gateway process's OS APIs. SSH Hosts use a bounded,
   asynchronous, read-only shell command over the existing SSH connection
   configuration. Concurrent reads for one user/Host share one in-flight
   sample. Linux is the first SSH implementation; other remote platforms
   return `unsupported` until an adapter exists. WS Hosts return `unsupported`.
   Agent Hosts may sample only through the connector's `local` runtime alias,
   which owns the same machine the connector runs on. A non-local SSH alias has
   no accepted exec contract and returns `unsupported`, never `offline`.
3. Samples are cached per user and Host for 15 seconds. Every response carries
   `sampledAt` and `expiresAt`; clients must render expiry rather than treating
   old values as live.
4. A failed refresh returns `stale` when a previous sample exists and
   `offline` when none exists. The error is visible as data but is not logged
   with credentials or arbitrary command output.
5. Platform APIs that do not provide a load average, including Windows, return
   `null` for CPU/load rather than displaying a fabricated zero. Other
   available local metrics remain usable.
6. GPU is an optional adapter field. The base contract returns `null` until a
   vendor-specific collector can be added without changing the CPU/memory/disk
   contract.

## Consequences

This keeps the first implementation small and compatible with the single-host
Gateway design. It does not yet provide high-frequency monitoring, historical
charts, GPU metrics, or telemetry for WS Hosts or non-local Agent aliases. Those
capabilities require separate provider/agent contracts and must not be inferred
from a stale sample.
