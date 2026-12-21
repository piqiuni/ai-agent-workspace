# Hosts

Hosts identify the machine that owns paths, CLI sessions, and execution. The
user must be able to distinguish Local, SSH, WebSocket, and Agent Hosts, see the
age and result of each kind of probe, and refresh one source without erasing
another.

## Sub-features

- `host-register` creates a local or explicitly configured remote Host.
- `host-probe` reports availability and CLI capability separately.
- `host-refresh` invalidates stale evidence for the selected Host and kind.
- `host-freshness` shows last success, elapsed time, timeout, skipped, and error
  states without displaying missing data as zero.
- `host-isolation` keeps two Hosts' probe and telemetry updates independent.
- `host-verify-workspace` invokes the Host path authority used by Workspaces.

## How to get to it (user POV)

- Open **Settings -> Hosts & CLIs**.
- Add or edit a Host, then use its probe/refresh control.
- Compare the resource sample time, CLI check time, quota time, and errors for
  that Host.
- Open **Settings -> Projects** and verify a Workspace on the same Host.

## Driving it with verify-sovrel

Preconditions:

- `doctor --run-id <run-id>` passes.
- Use the helper-created Local Host for an offline, credential-free baseline.
- Add SSH/Agent Hosts only when the user explicitly supplies an isolated target;
  never copy personal SSH configuration into evidence.

- **Prove the local Host.** Run
  `node .cursor/skills/verify-sovrel/scripts/sovrel-verify.mjs drive workspace --run-id <run-id>`.
  This creates the isolated local Host through the production API and proves
  that its path report authorizes a Workspace.
- **Read the Host projection.** Run
  `node .cursor/skills/verify-sovrel/scripts/sovrel-verify.mjs inspect get /api/hosts --run-id <run-id> --save hosts.json`.
  Confirm one expected Host ID, stable kind `local`, and no leaked credentials.
- **Exercise the rendered controls.** Open **Settings -> Hosts & CLIs** in the
  running browser, trigger a health/CLI refresh, capture the busy state and final
  timestamped result, and leave the Projects view unchanged.
- **Use an isolated slow source.** For performance or timeout journeys, add a
  controlled local endpoint that delays only that source. Capture start/end
  times for another Host action before, during, and after the delay. Do not use
  a real personal Host to create a timeout.
- **Capture proof.** Keep the Host list screenshot and ARIA snapshot, the
  `/api/hosts` response, probe timestamps, and any controlled endpoint receipt
  under the active evidence directory.
- **Report gaps separately.** A fixture Host or synthetic endpoint is V4 only
  for Gateway behavior. Real SSH authentication, host-key handling, remote CLI,
  and installed desktop behavior require V5 evidence.

## Gotchas

- A Host name can change; IDs and Host-scoped storage keys must not be derived
  from it.
- Transport reachability, CLI availability, login state, quota, and path
  verification are different facts. Do not collapse them into one green dot.
- A cached result must carry its time and stale/error state. Missing or failed
  samples are not zero.
- Refreshing or timing out one Host must not clear another Host's successful
  data.
- Never place an SSH private key, token, cookie, raw remote path, or command
  containing credentials in logs, issues, or evidence.
