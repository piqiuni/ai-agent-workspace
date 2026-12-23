# Real Runs and Task Artifacts

Issue #451 binds the Runs tab to the authenticated `GatewaySource` instead of
starting the fixture controller. `createRunsGatewaySource()` is the sole adapter:

- explicit `demo` selection uses fixture Runs and artifact data;
- every `real-not-ready` state stays non-ready and exposes no fixture fallback;
- `real-ready` calls `runs.snapshot`, `runs.follow`, and `runs.artifacts` through
  the negotiated mobile protocol handle.

`RunsScreen` consumes ordered task/delegation/Swarm snapshots, sends ACKs only
after an event is applied, resyncs on cursor gaps or server `resync-required`,
keeps a read-only cache while offline, and clears it on revocation or Gateway
replacement. The screen distinguishes loading, unsupported, permission-denied,
incompatible, no-Gateway, offline, error, and authoritative empty states.

The task detail sheet has `Task`, `Changes`, and `Preview` tabs. `Changes` and
`Preview` reuse the existing `ArtifactChangesPanel` and
`ArtifactPreviewPanel`; the task's mobile session ID (or opaque task ID for a
delegation without a source session) is the artifact scope. Large files,
truncated diffs, binary files, expired artifacts, unavailable artifacts, and
out-of-scope paths render explicit placeholders. The detail sheet renders no
`allowedActions` and offers no generic retry.

## Intent Boundary

Buttons in the preview panel only prepare typed user-initiated intents and show
a notice. They never call `Linking`, open a WebView, download a file, or launch
a service automatically. A native transfer/open adapter and physical-device
verification remain external V4/V5 work.

## Focused Verification

```powershell
node --import tsx --test tests/runs-real-binding.test.ts tests/runs-controller.test.ts tests/runs-projection.test.ts tests/artifacts-*.test.ts
npm run typecheck
npm run check:lines
npm run check:i18n
```
