# Native Windows multi-machine acceptance

This workflow proves the native Windows-to-Linux execution boundary for the
Wave 2 cross-host work. It starts the packaged headless Gateway from an
unrelated working directory with an isolated `CODEX_HUB_DATA`, isolated
`CODEX_HOME`, and isolated loopback port, then drives the real HTTP/SSE
surface in this order:

1. Tier-2 SSH preflight for the direct worker and the optional chain worker.
2. Direct OpenSSH port forwarding and a two-hop forwarding path against
   disposable loopback HTTP fixtures. POSIX clients use raw `ProxyJump`;
   native Windows stages the two hops as a jump-host TCP forward followed by a
   dedicated second SSH tunnel, avoiding OpenSSH's nested proxy pipe.
3. Host creation, SSH readiness, provider compatibility, fresh telemetry, and
   verified Workspace path mapping.
4. Remote Codex session creation and an interrupt/terminal recovery check.
5. A cross-host agent message sent through the packaged UI, followed by
   receipt/settlement/event checks through the API.
6. Ordered projection, final assistant text, idle-after-final, non-streaming
   detail, and cold SSE convergence checks.
7. Provider, Display, and End-to-end trusted TPS checks through API and UI.
8. Packaged UI render, screenshots, and zero console/page/request errors.
9. Bounded process, port, tunnel-fixture, and temporary-directory cleanup.

The real two-machine run belongs to the acceptance coordinator after merge.
This repository contains the deterministic orchestrator tests and the dry-run
and preflight gates; it does not guess a package, profile, host, or credential.

## Commands

Dry-run (default; no sockets, no remote writes):

```powershell
npm run acceptance:multimachine -- `
  --profile scripts\tier2-profiles\<primary>.env `
  --chain-profile scripts\tier2-profiles\<chain>.env `
  --package <path-to-Sovrel_x.y.z_x64.msi> `
  --dry-run --json
```

Read-only network preflight (one bounded SSH command per worker):

```powershell
$env:CODEX_SSH_TIER2_ALLOW_NETWORK = '1'
npm run acceptance:multimachine -- `
  --profile scripts\tier2-profiles\<primary>.env `
  --chain-profile scripts\tier2-profiles\<chain>.env `
  --package <path-to-Sovrel_x.y.z_x64.msi> `
  --expected-sha256 <64-hex-sha256> `
  --preflight --json
```

Full acceptance (requires both explicit gates):

```powershell
$env:CODEX_SSH_TIER2_ALLOW_NETWORK = '1'
$env:SOVREL_MULTIMACHINE_ACCEPTANCE_ALLOW_RUN = '1'
npm run acceptance:multimachine -- `
  --profile scripts\tier2-profiles\<primary>.env `
  --chain-profile scripts\tier2-profiles\<chain>.env `
  --env-file C:\Temp\acceptance-inputs.env `
  --package <path-to-Sovrel_x.y.z_x64.msi> `
  --expected-sha256 <64-hex-sha256> `
  --run-id <8-32-lowercase-hex> `
  --evidence-dir C:\Temp\SovrelAcceptance\<run-id> `
  --run
```

`--profile` and `--chain-profile` accept an explicit profile file path or an
alias in `scripts/tier2-profiles/`. `--env-file` is optional and accepts only
the allowlisted Tier-2 keys plus `SOVREL_MULTIMACHINE_ACCEPTANCE_CHAIN_PROFILE`
and `SOVREL_MULTIMACHINE_ACCEPTANCE_GATEWAY_SECRET_FILE`. Process environment
values override the env file for the primary worker.

`--gateway-secret-file <path>` (or the `..._GATEWAY_SECRET_FILE` env reference)
is optional. When omitted, the Gateway cookie secret is generated ephemerally
and never printed. SSH keys, known_hosts entries, and any CPA runtime keys are
references only; inline secret values are rejected, and the orchestrator never
logs credential material. A real CPA-backed runtime is supplied on the worker
through `CODEX_SSH_TIER2_CODEX_BIN` and the worker account's own runtime
configuration, outside the CLI and its report.

## Profiles and topology

Both profiles use the strict `CODEX_SSH_TIER2_*` Tier-2 contract:
`HOST`, `USER`, `ROOT`, `REMOTE_ROOT`, `BRANCH`, `SSH_KEY`,
`KNOWN_HOSTS`, `CODEX_HOME`, `CODEX_BIN`, `APP_SERVER`, and `MODEL_MODE`.
Paths are absolute and isolated per run; run mode requires
`APP_SERVER=managed-websocket` or `proxy` so provider negotiation is real.
The remote worker must have `python3`, `git`, and the selected Codex runtime.

Topology is reported explicitly rather than conflated:

| Layer | Check | Result |
| --- | --- | --- |
| Raw network | Windows `ssh -L` to primary worker | direct one-hop tunnel |
| Raw network | Windows staged jump forward plus second SSH tunnel | two-hop network tunnel |
| Product | Host/session/message routing | one-hop only; multi-hop routed delegation is not claimed |

The chained network proof does not imply product-level two-hop delegation.
On Windows, the staged transport is recorded as
`staged-two-hop-forward`; it is a raw-network proof and is never attributed to
the product router.
ADR 0047 lists routed multi-hop delegation as a non-goal, so the report records
`product.oneHopOnly=true`, `multiHopSupported=false`, and
`twoHopDelegationAttempted=false`.

## Gates and evidence

Run mode requires `--run`, `SOVREL_MULTIMACHINE_ACCEPTANCE_ALLOW_RUN=1`, and
`CODEX_SSH_TIER2_ALLOW_NETWORK=1`. Preflight requires the network gate; dry-run
never opens a socket. Port `8060` (the normal user Gateway) is always rejected.

The report and screenshots are written to `--evidence-dir`. `report.json`
contains bounded step timings, versions, package SHA-256, stable failure
classifications, Host/workspace/session/message IDs, topology results,
projection watermarks and counts, TPS metric states/values, UI console/page
error summaries, and cleanup results. It omits prompts, bearer/cookie values,
private-key material, inline secrets, and absolute local paths.

The packaged UI checks the auth entry mode, opens the popout session, sends the cross-host
agent message through the dedicated "message agent" dialog (not read-only
`@host` context), waits for receipt and settlement, verifies the same final
text in the transcript and API, and opens the Usage page to verify the
Provider/Display/End-to-end trusted TPS labels. End-to-end TPS must be
available from verified terminal tokens. Provider or Display TPS may remain
explicitly unavailable when the Provider reports no same-clock generation
interval or the browser received no interval of increasing cumulative tokens.
Screenshots are
bounded to the session and Usage views and fail the run if any console error,
page error, or unexpected failed request occurs.

The real worker runtime should honor the acceptance prompts
`SOVREL_ACCEPTANCE_OK` (short final answer) and `SOVREL_ACCEPTANCE_HOLD`
(long-running command useful for the interrupt-recovery step). Prompt text is
not written to the evidence report.
