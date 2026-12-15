# Project management cross-version acceptance (#273)

Status: preparation; this document is not a passing acceptance report.

## Evidence rules

Run only against temporary data directories and synthetic local projects.
Record the exact source commit, Node/browser versions, OS, CPU, memory,
dataset size, sample count, and measurement boundaries. Report raw samples
with R-7 P50/P95; fixture generation is outside latency measurements.
Never infer a native, remote, or installed-app result from a browser fixture.

The final baseline must contain #264, #265, #271, and #272. Final integrated
results remain pending until those dependencies are merged and main CI passes.

## Scenario matrix

| Scenario | Required evidence | Current result |
| --- | --- | --- |
| Software project | Local Markdown initialization, task lifecycle, Run history, explicit review, artifact provenance, review draft | Pending integrated run |
| Research project | Literature status and experiment references in Markdown, authorized read-only research page | Pending #272 |
| Plugin uninstall | Research entry disappears; ordinary project remains usable; source bytes unchanged | Pending integrated run |
| Legacy open | Older project opens without file writes or implicit migration | Pending integrated run |
| Upgrade and rollback | Compare original file bytes and canonical references before/after explicit migration and restoration in an isolated copy | Pending integrated run |
| Large history | 100,000 synthetic messages; bounded visible window; report memory and latency | Pending |
| Concurrent sessions | Ten simulated sessions; identify protocol and concurrency boundaries | Pending |
| Plugin scale | Twenty declarative plugins; compatibility, authorization, revoke and namespace checks | Pending |
| Multiple hosts | Simulated disconnect/reconnect; unknown writes are never replayed | Pending |
| Desktop/mobile browser | English/Chinese, narrow/wide viewport, task/detail/layout/plugin flows | Pending final baseline |
| Long running | State duration, sampling interval, observed CPU/memory and failure count | Pending |

## Existing tools

- `scripts/bench-pm-ui.mjs`: real built UI and isolated Gateway; project/task
  scale, cold navigation, incremental refresh, project switching, sampled
  process-tree memory. It does not measure native installation or remote hosts.
- `scripts/bench-wp12-gateway.mjs`: isolated Gateway cold start, idle resources,
  process lifecycle and crash recovery.
- `scripts/smoke-long-transcript.mjs`: browser transcript behavior with synthetic
  HTTP/SSE responses. Its existing 1,500-item fixture is insufficient evidence
  for the 100,000-message acceptance requirement.
- Feature HTTP and browser tests: authorization, stale revisions, unknown
  outcomes, read-only references and localized responsive views.

Reuse these tools and shared test fixtures. Do not introduce a separate
production execution path for acceptance.

## Native and external checks

Not executed by the synthetic acceptance suite:

- Registered installer upgrade/uninstall, a fresh Windows user or VM.
- Native quick window/global shortcut and real terminal paste.
- Real phone/PWA background recovery and external HTTPS/TLS.
- Real provider/model calls and isolated remote Tier-2 hosts.
- Signed packages or release installation.

Keep these as explicit acceptance gaps with their existing tracking issues.
No publishing, deployment, automatic merge of worker output, or automatic
acceptance of artifacts belongs to this suite.
