# Mobile Artifacts

Issue #413 adds the mobile-only read model and Inspector surface for controlled
change review, image/document/media previews, and authorized service opening.
The phone never executes a workspace command, resolves a host path, or opens an
unchecked URL.

## Read Contract

`mobile/src/features/artifacts/snapshotProjection.ts` accepts one bounded,
read-only snapshot with exactly these fields:

```ts
{
  sessionId,
  revision,
  workspaceLabel,
  changes,
  artifacts,
  services,
  truncated,
  omitted: { changes, artifacts, services }
}
```

Artifacts and services carry opaque references (`artifact:v1:<handle>` and
`service:v1:<handle>`), never `file://` paths, arbitrary HTTP URLs, bearer query
strings, cookies, model keys, or SSH material. Unknown fields such as `url`,
`path`, `token`, or `headers` fail validation and become visible failure
placeholders instead of being forwarded to UI state. Duplicate IDs also fail
closed.

`ArtifactController` keeps the last valid snapshot cached for read-only viewing
across offline or failed refreshes. Permission-denied, forbidden, revoked,
authorization-revoked, and unsupported responses clear the snapshot and all
selections, so cached content cannot be serialized into an intent afterward.
Downloads, share intents, embedded previews, and service opens remain disabled
until a new authoritative snapshot is ready.

## Diff And File Tree

`diffModel.ts` produces a bounded unified-diff model and a nested file tree:

- Files: 400 maximum; 400 lines per file; 1,200 lines total; 64 KiB per patch;
  512 KiB total; 2,000 characters per line.
- Exceeding any budget stops parsing at the bound and emits a stable truncation
  reason plus a visible notice. Omitted files are counted.
- Binary, empty, unavailable, gateway-truncated, malformed, duplicate-path, and
  unsupported entries keep a visible placeholder rather than disappearing.
- Hunk records retain old/new line positions for additions, deletions, and
  context lines.

Paths follow a separate privacy gate:

- Repository-relative paths are normalized to POSIX separators. Traversal,
  path-context encoded markers and traversal, device names, control characters,
  and ambiguous Windows segments are rejected. Encoded `%2f`/`%5c` separators
  are decoded for sensitive-segment checks, while unrelated percent text such
  as `100%2e5` remains visible.
- Absolute POSIX, Windows, backslash-rooted, device, UNC, tilde, and `file://`
  paths never enter projected state. POSIX root segments (including `/./`,
  `/../`, and dotfile forms), Windows drives, root-relative backslash/device
  prefixes, tilde markers, user-home prefixes, and UNC server/share prefixes
  are removed before at most a two-segment tail such as `.../src/app.ts` is
  shown.
- Any relative or absolute path containing a sensitive segment such as `.ssh`,
  `.env`, private-key, or credential files renders `[redacted path]` and never
  exposes `relativePath`; distinct redacted paths retain opaque internal
  identities so they do not collide in duplicate checks or overwrite tree
  leaves.
- Diff headers, hunk section headings, backslash/backtick metadata lines, binary
  summaries, and unclassified metadata containing absolute machine paths
  (POSIX, Windows, backslash, mixed-separator, UNC, quoted/backtick, or
  bracket/quote-wrapped forms, including after Unicode/CJK punctuation) or
  sensitive path segments are replaced with fixed hidden-path placeholders
  before the model is exposed. Boundary detection is limited to explicit safe
  openings: start, whitespace, opening quotes/brackets and Unicode opening
  punctuation, colon, equals, angle brackets, pipe, and direct CJK punctuation.
  Framework-relative paths such as `pages/[id]/route.ts`,
  `app/(dashboard)/layout.tsx`, `C++/src/main.cpp`, and `a-/notes.md` remain
  visible. Literal `/dev/null` remains visible even when followed by sentence
  punctuation; other `/dev/...` paths are hidden. File-header tokens unwrap
  exact matching quote pairs and reject mismatched wrappers. Relative paths
  beginning with closing punctuation are rejected, and closing-wrapper prefixes
  before absolute roots or `~/`/`~\` home paths fail closed in metadata. ANSI
  and control sequences are normalized before checks and never exposed in
  rendered metadata.

## Artifact Projection

`artifactProjection.ts` accepts an explicit MIME allowlist and never sniffs or
loads a URL:

| Kind | Allowed MIME | Behavior |
| --- | --- | --- |
| Image | `image/png`, `image/jpeg`, `image/webp`, `image/gif` | On-demand; bounded aspect ratio; no SVG |
| Document | `text/plain`, `text/markdown`, `application/pdf` | Text bounded to 60,000 code points; PDF requires an isolated viewer |
| Media | `audio/mpeg`, `audio/mp4`, `audio/aac`, `audio/wav`, `audio/ogg`, `video/mp4`, `video/webm`, `video/quicktime` | On-demand, never autoplays |

HTML and SVG are intentionally unsupported because they can carry active
content. Text previews strip terminal escape sequences and disallowed control
characters. Images and videos retain bounded dimensions; audio and video retain
optional duration. Failure placeholders preserve the original kind and reserved
aspect ratio so layout does not jump after a media load failure.

The optional document `textTruncated` flag lets a Gateway report that it bounded
inline text before transport. It is boolean-validated and is combined with the
mobile projection's own character limit, so truncated document previews retain
the visible truncation notice.

## Links, Embedding, And Services

The link and embed policy is intentionally fail-closed:

- External links accept public HTTPS origins only. `javascript:`, `data:`,
  `file:`, `http:`, credentials in the authority, custom ports, IP literals,
  loopback/private/reserved networks, local suffixes, single-label hosts,
  control characters, backslashes, and secret-like query keys are blocked.
- Every allowed external link still requires an explicit confirmation and
  returns `openAutomatically: false`. Optional `allowedHosts` performs exact
  matching with no wildcard or subdomain expansion.
- Artifact embedding produces native-image, native-text, native-media, or
  isolated-PDF-viewer intents with JavaScript disabled and external links routed
  back through the link policy.
- Embedded service previews require both an explicit `embedded` mode and an
  `isolated-origin` grant. Same-origin or unknown origins are blocked.
- Service opens use only the opaque Gateway resource and `gateway-resolved`
  transport. Host-browser opens remain confirmation-gated; expired,
  permission-denied, unavailable, and malformed services can never produce an
  open intent.

No function in this feature calls `Linking`, a WebView, a browser, or a native
file API.

## Download And Share Intents

- `createDownloadIntent` requires an explicit user action, checks the transfer
  size limit, and returns a `gateway-transfer` intent with the opaque artifact
  reference. It never contains a URL or host path.
- `createShareIntent` requires a completed receipt with an opaque local handle
  (`local:v1:<handle>`), matching artifact ID, MIME type, byte length, and a
  SHA-256 digest. Pending, mismatched, path-bearing, or malformed receipts are
  denied.
- Share filenames are basenames sanitized to a strict character set, with
  traversal, reserved device names, and sensitive names replaced by
  `artifact.<extension>`.

## Inspector Integration

The session Inspector uses `ArtifactChangesPanel` for the Changes tab and
`ArtifactPreviewPanel` for the Preview tab. Selecting a file tree entry updates
the bounded diff view. Preview cards render document text inline and reserve
frames for image/video/media and failure placeholders. Authorized service cards
show only their Gateway-granted modes.

In the fixture shell, buttons prepare a typed intent and show a notice; they do
not open an external page, WebView, download, or share sheet. A production
native adapter should consume those intents, resolve opaque references through
the Gateway, and enforce the platform confirmation boundary.

## Tests And Limits

- `mobile/tests/artifacts-diff.test.ts`: path privacy, tree aggregation,
  line-numbered hunks, byte/line/file caps, long lines, binary/empty/truncated
  placeholders, duplicate and traversal failures.
- `mobile/tests/artifacts-projection.test.ts`: image/document/media allowlists,
  text bounds, PDF isolation, explicit and post-load failure placeholders,
  duplicate IDs, snapshot contracts, offline cache retention, and invalid
  snapshot handling.
- `mobile/tests/artifacts-security.test.ts`: HTTPS-only external links,
  private-host and scheme negatives, allowlist matching, artifact embed modes,
  isolated service embeds, confirmation gates, opaque download intents, and
  receipt-verified share intents.

Issue #451 adds the real Gateway read boundary for Runs and task-scoped
artifacts (`core.runs` in `server/src/mobile/runs/`). It reads persisted task,
delegation, transcript, verified media-reference, and registered-service
metadata through `GatewaySource`; the phone still never resolves a Host path or
opens a URL automatically. Native WebView/PDF/media rendering, OS download/share
handlers, binary transfer execution, and physical-device acceptance remain
external V4/V5 gates. Deterministic verification covers the server read model
and projection, mobile real-source binding, controller ACK/resync, artifact
projection, typecheck, line limits, and i18n.

Runs responses carry explicit `truncated`/`omitted` metadata and must be bounded
below the shared 16 KiB JSON string limit and 64 KiB control-frame limit. The
real-ready binding requires the negotiated `core.runs` capability and exact
method revisions/safety before sending any request; `runs.snapshot` and
`runs.follow` are required, while `runs.artifacts` is validated only when
advertised. Runs use the existing `OfflineDataProvider` gateway/user partition
and include gateway/user/device trust context in every cache key. `suspended`
restores a snapshot only while the same process/provider instance still holds
it, without becoming a generic error; revocation tombstones the last trusted
scope, and switches cannot read another partition.

Production startup does **not** wire cross-process encrypted Runs persistence:
the JS-shell provider uses `do-not-persist` process memory. Cache restoration
after a killed/restarted process is not claimed or verified; an encrypted
`NativeEncryptedStorage` adapter would have to be wired by a separate native
device acceptance change before making that claim.
