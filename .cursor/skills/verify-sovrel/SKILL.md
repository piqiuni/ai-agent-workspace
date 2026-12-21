---
name: verify-sovrel
description: Drive and verify the real Sovrel Gateway, browser workbench, Hosts, attachments, Image Studio, and mobile integration. Use for V1-V5 evidence, regressions, acceptance checks, or when an agent needs a reproducible isolated Sovrel instance.
---

# Verify Sovrel

Use this skill to launch an isolated Sovrel Gateway, prove a user journey through
its real surface, and keep sanitized evidence after teardown. Never drive the
user's installed Gateway or use its data directory.

## Launch

Prerequisites:

- Run from the repository root in PowerShell 7 on Windows or a POSIX shell
  elsewhere.
- Install dependencies once with `npm ci`.
- Build and stamp the web UI and Gateway with
  `node .cursor/skills/verify-sovrel/scripts/sovrel-verify.mjs build`. The
  helper runs `npm run build`, fingerprints all server/web source inputs, records
  every `server/dist` and `web/dist` hash, and refuses if sources changed during
  the build. Repeat whenever the checkout or source inputs change.

Run `build` before any new source baseline. `start` and every Doctor snapshot
recompute the source and artifact fingerprints, so stale or modified `dist`
output cannot produce current-SHA V4 evidence.

Start one isolated instance with a fresh run ID:

```powershell
$runId = "workspace-" + (Get-Date -Format "yyyyMMdd-HHmmss")
node .cursor/skills/verify-sovrel/scripts/sovrel-verify.mjs start --run-id $runId
```

The helper creates three empty temporary directories, redirects Home,
`USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`,
`PASEO_HOME`, `XDG_CONFIG_HOME`, and Provider binaries into that temporary
environment, reserves a free loopback port, starts `server/dist/index.js` with
random ephemeral credentials, and waits for `/api/health`. Ready means the
helper exits `0`, prints the loopback URL and evidence directory, and the data
directory contains only fresh verification state. The helper never changes the
repository data directory or the installed app.

Evidence directories are exclusive: an explicit run ID cannot be reused after a
successful run, a failed launch, or cleanup. Omit `--run-id` to receive a
timestamp-and-random run ID.

The ignored evidence directory is
`artifacts/verify-sovrel/<run-id>/`. Its `.state.json` contains short-lived
verification credentials and a session cookie for this isolated instance. Never
paste, commit, or publish `.state.json`, cookies, passwords, or raw Gateway logs.
`cleanup` removes the state file; the sanitized evidence files remain.

## Doctor

Run this before every drive and whenever startup looks suspicious:

```powershell
node .cursor/skills/verify-sovrel/scripts/sovrel-verify.mjs doctor --run-id $runId
```

Doctor is read-only against the running app. It requires all of the following:

- the recorded PID is alive and owns the exact loopback listening port;
- the exact per-run launch marker and data sentinel match the recorded PID;
- the evidence-bound sentinel exists in the isolated data directory;
- `/api/health` returns product `ai-agent-workspace` and the package version;
- the current Git commit still matches the commit recorded at launch;
- the current source fingerprint and every build artifact still match the
  stamped `npm run build` output;
- the stored authenticated session can read `/api/me`;
- `/api/workspaces` and `/api/projects` are readable empty SQLite-backed views.

Each check writes a new snapshot named
`artifacts/verify-sovrel/<run-id>/doctor-<phase>-<timestamp>-<nonce>.json`; it
never overwrites the initial-start, pre-drive, pre-inspect, or post-drive
snapshot. A failed doctor is a failed verification run. Stop and run cleanup;
do not point the helpers at another port or database.

## Drive

The built-in V4 workspace journey is:

```powershell
node .cursor/skills/verify-sovrel/scripts/sovrel-verify.mjs drive workspace --run-id $runId
```

The journey uses Playwright with Microsoft Edge by default and opens the real
loopback gateway. Before the browser loads, it seeds one local Host through an
independent authenticated production API session. It then logs in through the
rendered form, adds a real temporary folder through **Settings -> Projects ->
Add folder manually -> Add to list**, clicks **Verify path**, waits for
**Verified**, captures a path-masked screenshot and ARIA snapshot, then reopens
the stored SQLite-backed state through an independent GET request. It asserts
exactly one Host, Project, and Workspace row, so accidental discovery of host
data fails the run. It installs no route mocks or request interception.

Run other journeys from the matching file under `features/`. Reuse the same
running instance and stable selectors. A controlled fake may replace only an
explicit external boundary such as a paid model provider; it may never replace
Gateway storage, authentication, Host authority, or the browser UI.

For read-only inspection against the isolated instance:

```powershell
node .cursor/skills/verify-sovrel/scripts/sovrel-verify.mjs inspect get /api/hosts --run-id $runId --save hosts.json
node .cursor/skills/verify-sovrel/scripts/sovrel-verify.mjs inspect get /api/workspaces --run-id $runId --save workspaces.json
```

`inspect` accepts only authenticated GET paths under `/api/`. Output is scrubbed
of the run's temporary roots before it is printed or saved.

## Evidence

Every V2-V5 result records:

- commit SHA, OS, Node version, browser channel, gateway version, run ID, and
  exact commands;
- the user-visible entry point, literal actions, and result;
- sanitized screenshot and ARIA snapshot or HTTP receipt;
- alias-only evidence (`$VERIFY_*`/`$REPO`), including Windows JSON-escaped
  paths, with cookies and private keys redacted;
- an independent read-only re-check of persisted state or receiver-side
  evidence;
- process exit code, mock/external boundaries, cleanup result, and unverified
  items.

Evidence grades are separate:

- **V1:** typecheck and build.
- **V2:** unit and contract tests.
- **V3:** fixture-driven UI or topology.
- **V4:** real loopback Gateway plus its real browser/API surface, with only
  external systems substituted where declared.
- **V5:** installed app, real device, real Host/provider, or real deployment.

An image in a UI is not proof that a provider received bytes. A successful
button is not proof that another view or the database agrees. Expo opening is
not proof of Gateway connectivity. A fixture or missing CI record is never
higher-grade evidence.

The helper writes `workspace-evidence.json` on both success and failure. It
stores `exitCode`, scrubbed errors, actual side effects, and remaining gaps.
After a failed drive, run cleanup before starting another attempt.

## Cleanup

```powershell
node .cursor/skills/verify-sovrel/scripts/sovrel-verify.mjs cleanup --run-id $runId
```

Cleanup kills only the recorded PID, and only after checking the instance
sentinel, port owner, and Gateway command line. It never kills by process name.
It also requires the exact per-run launch marker and requires the recorded PID
to be the sole owner of the recorded loopback port. Missing ownership evidence,
`lsof`/PowerShell query failure, PID reuse, a mixed owner set, or a rebound port
causes cleanup to refuse, write `cleanup.json` with `portReleased: false`, and
leave scratch/state intact for investigation.
If graceful termination does not finish within the bound, cleanup repeats the
full ownership check before any SIGKILL escalation and refuses if PID identity,
launch marker, sentinel, or port ownership changed.
It removes only the three `sovrel-verify-*` temporary directories created for
this run, verifies the port is released, removes `.state.json`, and writes
`cleanup.json`. It never removes screenshots, snapshots, receipts, or evidence
JSON. Confirm the evidence files still exist after cleanup.

## Helpers

All helpers live in `scripts/sovrel-verify.mjs` and are invoked through Node:

| Command | Purpose |
| --- | --- |
| `build` | Run `npm run build` and write the exact source/artifact stamp |
| `start --run-id <id>` | Create isolated runtime and launch Gateway |
| `doctor --run-id <id>` | Read-only identity, version, port, auth, and data check |
| `drive workspace --run-id <id>` | Execute the built-in real workspace journey |
| `inspect get <path> --run-id <id> [--save <file>]` | Authenticated read-only API evidence |
| `cleanup --run-id <id>` | Owned-process and temporary-state teardown |

## Feature Map

Read [features/README.md](./features/README.md) before choosing a journey. The
map is the maintained source for user entry points and observable end states.
