# ADR 0036: Meeting Recording, Speaker Diarization, and Structured Analysis

- Status: Accepted (Phase 1 MVP)
- Date: 2026-12-25
- Decision owner: user
- References: Issue #375

## Context

Users asked for a way to record or import meeting audio, transcribe it with
speaker diarization ("who said what"), rename speakers, replay audio synchronized
with the transcript, and extract structured summaries, decisions, and action
items.

Repository inspection identified four core constraints that govern this design:

1. `transportLimits.ts` caps buffered HTTP bodies at 32 MB (`voiceStt.ts` caps
   base64 payloads at 15 MB). A 1-2 hour meeting recording easily exceeds 32 MB
   and must be uploaded via chunked streaming directly to disk.
2. `REMOTE_CSP_POLICY` previously relied on `default-src 'self'` without an
   explicit `media-src` directive. Local audio playback requires same-origin
   `Accept-Ranges` byte-range streaming and explicit `media-src 'self' blob:`.
3. `src-tauri/Cargo.toml` does not yet carry native WASAPI loopback capture
   dependencies (`wasapi`/`cpal`). System + mic dual-track desktop capture
   belongs to Phase 2 rather than blocking Phase 1 MVP.
4. Sovrel enforces `autoDownloadDisabled: true`: large local diarization
   models (`pyannote`, WhisperX, `sherpa-onnx`) must remain optional Bring Your
   Own (BYO) installations probed read-only, never downloaded automatically.

## Decision

### 1. Compliance Consent Banner and Active Recording Indicator

- Every meeting surface shows a prominent compliance consent notice reminding
  the user to obtain participant consent in accordance with local recording laws.
- Audio upload initialization and browser microphone recording are fail-closed
  until the user explicitly checks consent acknowledgment
  (`consentAcknowledged: true`, recorded with `consentAcknowledgedAt`).
- Whenever browser microphone capture is active, the UI displays a persistent,
  unmissable active recording indicator (`REC` badge + elapsed timer + stop
  button). Recording stops automatically on unmount, `pagehide`, or stream
  error; Sovrel never records silently in the background.

### 2. Chunked Streaming Upload Protocol

To bypass the 32 MB single-body transport cap and avoid buffering multi-hundred-MB
files in RAM:

1. `POST /api/meetings/:id/upload/init` validates meeting ownership, consent
   acknowledgment, allow-listed audio MIME type, sanitized filename, bounded
   total size (up to 512 MiB), bounded chunk size (default 4 MiB, max 8 MiB),
   and optional full-file SHA-256 hex digest.
2. `PUT /api/meetings/:id/upload/:uploadId/chunks/:index` accepts raw
   `application/octet-stream` directly from the Node request stream (not
   multipart, not base64 JSON). Each chunk is streamed to a temporary `.part`
   file with a strict byte ceiling, SHA-256 verified against the optional
   `X-Chunk-Sha256` header, and atomically renamed to `chunk-<index>.bin`.
   Chunks may arrive out of order and can be resumed by querying
   `GET /api/meetings/:id/upload/:uploadId`.
3. `POST /api/meetings/:id/upload/:uploadId/complete` verifies all contiguous
   chunks are present, streams them sequentially into the final audio file,
   verifies total bytes and optional full-file SHA-256, checks binary audio
   magic bytes (rejecting spoofed HTML/scripts/executables with 415), updates
   the meeting status to `ready`, and deletes the staging directory.
4. `DELETE /api/meetings/:id/upload/:uploadId` aborts an upload and removes
   its staging directory.

### 3. Same-Origin `Accept-Ranges` Audio Playback and CSP `media-src`

- `REMOTE_CSP_POLICY` explicitly sets `media-src 'self' blob:;` so same-origin
  meeting audio streams and in-memory browser preview blobs play cleanly while
  blocking arbitrary cross-origin media hosts.
- `GET /api/meetings/:id/audio` streams directly from disk via
  `fs.createReadStream` with:
  - strict authenticated user ownership (cross-user access returns `404`),
  - `Accept-Ranges: bytes`,
  - `206 Partial Content` with `Content-Range` for valid single byte ranges,
  - `416 Range Not Satisfiable` with `Content-Range: bytes */<size>` for invalid
    ranges,
  - `X-Content-Type-Options: nosniff` and `Cache-Control: private, no-store`.

### 4. Isolated Storage, Vault Exclusion, and One-Click Hard Delete

- Meeting audio and staging chunks live exclusively under
  `CODEX_HUB_DATA/meetings/<safeUserId>/<meetingId>/` with `0700` directory and
  `0600` file permissions and strict realpath containment checks rejecting
  symlinks or traversal paths.
- Meeting records, transcripts, analyses, API keys, and audio files are
  explicitly excluded from Sovrel Vault export/backup/restore.
- One-click hard delete (`DELETE /api/meetings/:id`) verifies path containment,
  deletes the meeting directory and all staging files from disk first (so a
  transient disk lock never orphans unreferenced audio), then deletes the SQLite
  `meetings`, `meeting_segments`, and `meeting_upload_sessions` rows inside an
  immediate transaction.

### 5. Pluggable Diarization Adapters, Secret Encryption, and BYO Probe

- Cloud diarization adapters support:
  - **Deepgram** (`/v1/listen?diarize=true&utterances=true`)
  - **OpenAI Diarize** (`/v1/audio/transcriptions` with `diarized_json` /
    `verbose_json` parsing)
  - **Gemini Audio** (`generateContent` with structured speaker JSON parsing)
- Provider API keys are encrypted at rest with AES-256-GCM using a key derived
  via HKDF-SHA256 from the Gateway master secret (`sovrel:meetings:salt:v1`).
  Keys are write-only (only a short masked hint is returned to the browser) and
  scrubbed from error text before logging or HTTP responses.
- Outbound provider URLs enforce strict SSRF guards: `http:`/`https:` only, no
  embedded credentials, no redirects (`redirect: "error"`), and blocking private
  RFC1918/link-local/metadata/ULA IP ranges except explicit loopback endpoints
  (`127.0.0.1`, `localhost`, `::1`).
- Local offline diarization probe (`GET /api/meetings/probe-local`) performs a
  strictly read-only scan for user-installed `whisperx`, `sherpa-onnx`,
  `whisper-cli`, or `whisper` executables and configured model file paths. It
  always reports `autoDownloadDisabled: true` and never downloads weights or
  binaries.

### 6. Structured Analysis, Markdown Export, and Human-Confirmed Plan Promotion

- Structured analysis extracts an executive summary, speaker talk-time stats,
  decisions, and action items locally from the diarized transcript (no implicit
  cloud LLM calls required).
- Markdown export formats metadata, summary, decisions, escaped action-item
  table, and full timestamped speaker transcript without leaking secrets or host
  filesystem paths.
- Promoting an action item to Project Plan is strictly human-confirmed:
  `POST /api/meetings/:id/promote-to-plan` fails closed unless
  `confirmed === true`, and produces a sanitized payload compatible with the
  existing Plan intake contract (`POST /api/projects/:id/pm/chat-intake`). It
  never auto-creates tasks, runs tools, or modifies repositories.

### 7. Optional Extensions Plugin Integration

- `meetings` is removed from `BUILT_IN_ACTIVITIES`, `BUILT_IN_ACTIVITY_IDS`,
  and `DEFAULT_PINNED_ACTIVITY_IDS` so the primary Activity Bar stays focused.
- Register `meetings` as a first-class optional extension (default **OFF**,
  declared in `starterCatalogData.ts` / `starterCatalog.ts` with
  `quickAction: "open-meetings"` and `defaultEnabled: false`, persisted via
  `pluginPrefs` + `pluginControlPreferences`).
- While disabled, persisted or navigated `meetings` activity states safely fall
  back to `sessions`, and `ActivityCanvasHost` refuses to render `MeetingsView`.
- Once enabled in Extensions:
  1. The Meetings plugin card exposes a direct **Open Meetings** action that
     launches the lazy-loaded `MeetingsView` canvas even without pinning.
  2. An optional **Pin to Activity Bar** toggle calls
     `activityRegistry.register(...)` / `unregister('meetings')` and updates
     `sovrel.ui.pinnedActivities` (flowing into the mobile More sheet when
     pinned). Disabling the plugin immediately unregisters and unpins it and
     falls back to `sessions` if currently viewing `meetings`.
- All ADR 0036 `/api/meetings/*` security, Vault-exclusion, consent-banner, and
  hard-delete invariants remain unchanged, and declarative plugin boundaries
  (ADR 0025 / ADR 0027) remain strictly fail-closed.

## Phasing Roadmap

- **Phase 1 (Implemented here)**: ADR 0036, chunked streaming upload,
  same-origin `Accept-Ranges` playback, CSP `media-src`, isolated storage + hard
  delete, Deepgram / OpenAI Diarize / Gemini Audio adapters with AES-256-GCM key
  storage, BYO read-only CLI probe (`autoDownloadDisabled: true`), local
  structured analysis + Markdown export + explicit Promote-to-Plan confirmation,
  and full `MeetingsView` optional extension (moved out of the default built-in Activity Bar per Issue #591).
- **Phase 2 (Follow-up)**: Windows Tauri WASAPI loopback + microphone dual-track
  recording (native separation of "me" vs. "others"), tray recording indicator,
  and crash-safe rolling segment flush.
- **Phase 3 (Follow-up)**: Optional BYO local offline WhisperX / `sherpa-onnx`
  execution runner (strictly user-supplied models, `autoDownloadDisabled: true`).

## Consequences

- Multi-hour meetings upload reliably without raising the global 32 MB HTTP body
  limit or weakening `express.json`.
- Sensitive meeting audio stays strictly isolated from Vault backups and can be
  completely purged in one action.
- Users retain explicit legal consent control, speaker attribution edits, and
  human-in-the-loop confirmation before any action item enters Project Plan.
