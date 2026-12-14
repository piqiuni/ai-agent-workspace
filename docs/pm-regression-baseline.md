# PM migration and scale regression (#256)

## Reproduction

The tested product is frozen at `ba76632911f78a80d85e701d413c7476424fc369`.
The benchmark adds fixtures and measurement tooling without changing the product.
Run from the repository root using Node 22+ and an installed Edge browser:

```powershell
npm ci --ignore-scripts
npm run build
node --import tsx --test scripts/bench-pm.test.mjs scripts/bench-pm-lifecycle.test.mjs
node scripts/bench-pm-ui.mjs --output .artifacts/pm-baseline.json
npm test
npm run typecheck
npm run check:lines
npm run check:i18n
```

The UI command creates two independent temporary datasets, each containing
100 projects and 10,000 tasks. It launches the actual built Gateway and Plan UI,
uses real loopback APIs, and checks every task's composite reference after timing.
Each round verifies the complete source hash before cleanup. Raw samples and
environment, build, dataset and harness hashes are retained in the JSON report.

The recorded timestamp is the measuring machine's clock, retained unchanged.
After measurement, the only UI harness change widened the rejected port range
from `< 10000` to `<= 10080` to exclude the last WHATWG forbidden port. To
reconstruct the exact measured harness hash, restore that single comparison.
Its recorded SHA-256 is
`7810bbd6acaeadeefcc4be5e4d9819a4d13174633822d424051af7157d643a8d`.
Byte-level tooling hashes also depend on checkout line endings. The measured
new PM scripts used LF; the existing `bench-wp12-gateway.mjs` used CRLF.
Git normalizes the latter to an LF blob, so reconstruct its CRLF checkout
before comparing the recorded sampler hash.

## Observed Results

Raw per-round samples are in `pm-regression-baseline.json`. All timings are ms:

| Round | Cold P50 / P95 | Incremental P50 / P95 | Switch P50 / P95 |
| --- | --- | --- | --- |
| 1 | 3060.75 / 3733.94 | 845.50 / 1356.79 | 838.87 / 1345.84 |
| 2 | 2996.96 / 4046.60 | 845.98 / 1848.18 | 832.55 / 1354.22 |

Each round verified all 10,000 task references and all 10,300 source files.
Both rounds preserved source digest
`26aa7eeecffec988c6797067922466f3572c171d23b9bb96c833047c3aa925ad`
and composite-reference digest
`d7ee73bfe2c4ea4bb56df89018e5656e71320ad7c2e2569554fc94069a564cbb`.

| Round | Samples per tree | Gateway WS / Private MiB | Browser WS / Private MiB |
| --- | --- | --- | --- |
| 1 | 115 | 245.13 / 315.35 | 729.23 / 447.97 |
| 2 | 108 | 256.86 / 319.16 | 726.64 / 446.86 |

Both accepted rounds recorded zero sampling gaps. Sampling ran for 94,644 ms
and 83,554 ms respectively; round duration also includes final hash
serialization/assertions after sampling stops. These remain sampled
observations, not guaranteed maxima.

## Measurement Contract

Cold samples use a fresh browser context with an already healthy Gateway.
They measure navigation through Plan and project selection until the exact
project-specific task is visible. They do not measure Gateway startup.
Incremental samples measure an explicit Refresh after an external title edit
has completed. Project switch samples end when the target task is visible.
Fixture generation, full reference verification and exact-byte rollback are
outside latency windows.

OS file caches are not flushed. Later samples share Gateway and browser caches.
This was a shared Windows development machine with other agents running
#259, #289 and #290 quality gates during this work. Load was not controlled;
these observations do not establish an idle-machine result or a performance
budget. R-7 P50/P95 values retain the per-round raw samples.

Gateway and browser process trees are sampled separately. Reported Working
Set/RSS and Windows Private Bytes are sampled peaks, not continuous maxima.
The nominal interval is 250 ms plus query overhead. Provider homes and PATH are
isolated; browser requests outside loopback are blocked without intercepting PM
API requests. No real provider, Git repository or GitHub account is required.

The existing Windows sampler had left its startup deadline active after READY,
allowing it to discard a later query. The tooling fix cancels that timer; a
Windows lifecycle test starts the real sampler, checks timer cancellation, and
performs two actual process-tree queries. A previous full attempt failed with
this sampling timeout and produced no accepted report. A later first-load
attempt exceeded the 30-second UI deadline under concurrent load; it also
produced no accepted report.

The timer fix did not eliminate every Windows browser-query stall. The harness
therefore bounds queries, retains the gap message and elapsed time, and reports
the sampling duration alongside the round duration and valid sample count.
It requires at least two samples of each tree. If `completeCoverage` is false,
memory is only an observed lower bound for the sampled portion; it must not
be presented as a complete-round peak. A sampler gap is separate from product
UI latency and full-source/reference correctness.

## Compatibility and Lifecycle

Fast fixtures cover two independent legacy rebuilds with identical composite
references, no Git, BOM/CRLF, unknown frontmatter and preserved prose. Opening
and rebuilding produce zero source writes. A stale digest rejects an external
edit conflict, and a fresh status edit preserves all unrelated bytes.

The lifecycle test covers initialization preview and stale confirmation,
explicit initialization and template confirmation, selected-text intake and
deduplication, queued Run without completing the task, execution receipt
without changing DoD, restart without replaying a failed unknown write, task
and project archive/restore, offline-host rejection and readable old history.
Rollback removes only operation-created files after checking their digests;
preexisting user notes retain their source hash.

## Known Baseline Gap

On the frozen baseline, mocked GitHub `updateItem` with `expectedUpdatedAt`
still runs `issue view`, `issue edit`, `issue view`, and resolves. This is an
existing conditional-edit safety defect tracked by #289. The conditional
comment test passing does not establish that conditional edits are safe.

The isolated fix at `99316d522004c6f8935acf8b279f5f4131fa04b0` was checked
without modifying the measured product: both `expectedUpdatedAt` and
`expectedDigest` conditional edits reject with HTTP 409 before any CLI call
(two rejected edits, zero CLI calls). Integration belongs to the coordinator's
independent #289 validation.

## Limits

No Tauri packaging, real provider execution, real GitHub writes or network
failure injection is exercised. Offline coverage uses a disabled local host.
Run/worktree failure and restart checks use an injected implementation rather
than launching a real provider. Memory is sampled across the complete round,
including read-only post-timing verification.

## Owner Validation

On the frozen product plus this tooling change:

- `npm run build`: passed; existing large-chunk advisory remains.
- `npm test`: 1,641 passed, zero failed/skipped, 714.163 seconds.
- Focused fixture/lifecycle/sampler tests: 5 passed.
- `npm run typecheck`: passed.
- `npm run check:lines`: 1,008 files passed.
- `npm run check:i18n`: zero unmigrated strings.
- `git diff --check` and UI harness syntax check: passed.

No Rust code changed; independent review and integration are separate from
these owner-run results.

After these measurements, the branch was rebased onto `b1114d6` and received
the WorkItem Fetch-safe listener, delegation bind-collision retry and chat
target-option wait fixes (`d7dec72`, `8dc57f4`, `a1892fb` in this branch).
The five focused tests and typecheck passed again after rebase. No scale
measurement was repeated and the 1,641-test result above remains evidence for
the original frozen product/tooling, not a full-suite claim for the rebased
integration. The coordinator runs independent repository gates on the latter.
