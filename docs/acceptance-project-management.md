# Project management cross-version acceptance (#273)

Status: integrated automated scenarios passed; native/external checks remain untested.

## Evidence rules

Run only against temporary data directories and synthetic local projects.
Record the exact source commit, Node/browser versions, OS, CPU, memory,
dataset size, sample count, and measurement boundaries. Report raw samples
with R-7 P50/P95; fixture generation is outside latency measurements.
Never infer a native, remote, or installed-app result from a browser fixture.

The final baseline must contain #264, #265, #271, and #272. Final integrated
baseline includes all four dependencies; #264 main CI 49443976143 passed.

## Final integrated evidence

Measured source: `8091884522fe40cdfded6359fc22dc648b5100d2`.
Independent tests started at `3d5f6f3`; the later main merge changed ancestry
only, with no file differences. All 1777 tests passed, zero failures/skips.
Typecheck, 1116-file line audit, strict i18n and sequential build passed.
Dual-platform CI 49442937604 passed for the identical tested contents.

Raw reports are committed under `.artifacts/273-*-final.json`; they include
source/harness/build hashes and individual samples. The observation report is
`.artifacts/273-gateway-observation-final.json`. Environment is listed below.

| Measurement | Round 1 P50/P95 (ms) | Round 2 P50/P95 (ms) |
| --- | --- | --- |
| Cold navigation, 5 samples each | 1785.88 / 1860.43 | 1794.84 / 1965.61 |
| Refresh, 20 samples each | 848.77 / 864.38 | 844.44 / 863.48 |
| Project switch, 20 samples each | 832.19 / 838.28 | 829.92 / 838.53 |

Both rounds used 100 projects / 10,000 tasks, verified every task and preserved
all source bytes. Sampled Gateway peak RSS was 281.12 / 286.27 MiB; browser
process-tree peak RSS 754.39 / 759.89 MiB. Sampling had no gaps.
These workload observations are not idle-resource budgets.

The 100,000-message synthetic transcript mounted 160 rows / 2808 DOM nodes,
with no errors or overflow at 1440px/390px. Navigation-to-window was 952.85 ms
and used JS heap 50,048,034 bytes. This single sample has no P50/P95 claim.

Ten-minute isolated idle Gateway observation: 600,008 ms, 120 samples,
119 CPU deltas, zero failures and clean exit. RSS median/peak/last:
72.75 / 84.97 / 73.29 MiB; private memory median/peak: 44.96 / 75.00 MiB.
Single-core CPU median/peak: 0 / 1.883%; normalized over 16 logical CPUs:
0 / 0.118%. Sampling intervals were 4866–5180 ms. The machine concurrently
ran the independent full test suite; idle refers to this Gateway, which only
received health polling. This finite observation proves neither long-term
stability nor a new CPU/resource budget, and peak RSS exceeded 80 MiB.

Final Gateway lifecycle run: five cold starts and five crash recoveries,
15-second warmup and thirty five-second idle samples. Cold P50/P95:
981.12 / 1053.83 ms; recovery: 660.14 / 689.53 ms. Median idle RSS:
69.11 MiB; private: 43.65 MiB. All four existing ADR 0026 gates passed,
with no orphan processes, port leaks or restart storm. These median-based
gates are separate from the ten-minute observation's sampled maximum.

## Scenario matrix

| Scenario | Required evidence | Current result |
| --- | --- | --- |
| Software project | Local Markdown initialization, task lifecycle, Run history, explicit review, artifact provenance, review draft | Passed integrated automated scenario |
| Research project | Literature status and experiment references in Markdown, authorized read-only research page | Passed integrated scenario and localized browser fixtures |
| Plugin uninstall | Research entry disappears; ordinary project remains usable; source bytes unchanged | Passed automated grant/revoke/removal coverage |
| Legacy open | Older project opens without file writes or implicit migration | Passed isolated HTTP/runtime coverage |
| Upgrade and rollback | Compare original file bytes and canonical references before/after explicit migration and restoration in an isolated copy | Source-file rollback passed; historical binary/database downgrade untested |
| Large history | 100,000 synthetic messages; bounded visible window; report memory and latency | Final synthetic sample passed |
| Concurrent sessions | Ten simulated sessions; identify protocol and concurrency boundaries | Two connectors, five concurrent requests each passed; real CLIs untested |
| Plugin scale | Twenty declarative plugins; compatibility, authorization, revoke and namespace checks | Passed integrated full suite |
| Multiple hosts | Simulated disconnect/reconnect; unknown writes are never replayed | Transport isolation passed; existing Run/delegation unknown-state regression passed |
| Desktop/mobile browser | English/Chinese, narrow/wide viewport, task/detail/layout/plugin flows | Passed browser fixtures; native/mobile devices untested |
| Long running | State duration, sampling interval, observed CPU/memory and failure count | Ten-minute idle observation passed health/cleanup; longer stability untested |

## Existing tools

- `scripts/bench-pm-ui.mjs`: real built UI and isolated Gateway; project/task
  scale, cold navigation, incremental refresh, project switching, sampled
  process-tree memory. It does not measure native installation or remote hosts.
- `scripts/bench-wp12-gateway.mjs`: isolated Gateway cold start, idle resources,
  process lifecycle and crash recovery.
- `scripts/smoke-long-transcript.mjs`: browser transcript behavior with synthetic
  HTTP/SSE responses; `TRANSCRIPT_ITEMS=100000` selects the acceptance dataset.
  `TRANSCRIPT_REPORT` records source, harness and built-asset hashes.
- Feature HTTP and browser tests: authorization, stale revisions, unknown
  outcomes, read-only references and localized responsive views.

Reuse these tools and shared test fixtures. Do not introduce a separate
production execution path for acceptance.

## Preliminary measurements

These measurements precede the final #264/#271 integration and must be rerun
against the final baseline. Raw reports are in the worktree `.artifacts/`
directory; they are diagnostic evidence, not final release acceptance.

Environment: Windows 10.0.26300 x64, Node 24.13.0, Edge 158.0.4370.61,
Intel Core Ultra 9 285H, 16 logical CPUs, 32,244.81 MiB visible memory.

- Real built UI: two isolated rounds, each 100 projects / 10,000 tasks;
  5 cold, 20 refresh and 20 switch samples per round. Cold P50/P95:
  2487.38/4042.24 ms and 2540.41/4323.19 ms. Refresh:
  852.67/870.90 ms and 856.82/871.43 ms. Switch:
  831.97/837.90 ms and 830.84/839.13 ms. Source byte digests matched.
- Gateway sampled peak RSS: 262.32 / 260.80 MiB; browser process-tree peak
  RSS: 727.38 / 744.98 MiB under the scale workload. Sampling covered
  71.8 / 72.1 seconds with no gaps. These are observed peaks, not budgets.
- Synthetic 100,000-message transcript: one sample, 160 mounted rows,
  2808 page DOM nodes, 1129.33 ms navigation-to-window, approximately
  48.93 MiB used JS heap. No page errors or narrow/wide overflow.
  One sample does not support P50/P95, and JS heap excludes process memory.
- Isolated Gateway lifecycle: five cold starts and five crash recoveries;
  P50/P95 1185.77/1303.11 ms and 694.50/767.22 ms. No orphan processes,
  port leaks or restart storm. Thirty idle samples at five-second intervals
  gave median RSS **81.57 MiB**, failing the existing ADR 0026 80 MiB gate;
  median private memory 42.93 MiB passed its 50 MiB gate. This short
  observation does not establish long-running stability; CPU remains unmeasured.
- A repeat with 15-second warmup (first run used five seconds), the same
  thirty five-second idle samples and five lifecycle samples passed all four
  gates: median RSS 69.45 MiB, private memory 43.82 MiB; cold P50/P95
  946.99/981.11 ms and recovery 955.11/979.45 ms. Both results are retained.
  The changed warmup and shared-machine load prevent attributing the first
  result to a confirmed product regression or claiming the failure resolved.

The benchmark's obsolete hidden-settings selector was replaced with the visible
workbench navigation. The initial timeout is retained as a failed harness run.
The signature-negative fixture now flips a byte, avoiding a random unchanged
signature when its first character already matched the replacement.

## Native and external checks

Not executed by the synthetic acceptance suite:

- Registered installer upgrade/uninstall, a fresh Windows user or VM.
- Native quick window/global shortcut and real terminal paste.
- Real phone/PWA background recovery and external HTTPS/TLS.
- Real provider/model calls and isolated remote Tier-2 hosts.
- Signed packages or release installation.

Keep these as explicit acceptance gaps with their existing tracking issues.
Native/external follow-up remains in #29; its historical candidate package
version does not identify this integrated source baseline.
No publishing, deployment, automatic merge of worker output, or automatic
acceptance of artifacts belongs to this suite.
