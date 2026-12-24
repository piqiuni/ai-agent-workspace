# ADR 0035: Quick Window Duplex / Hands-Free Voice Conversation

- Status: Accepted (Phase 1 MVP implemented; Phase 2 deferred)
- Date: 2026-12-24
- Issue: #374
- Decision owner: user

## Context

GitHub Issue #374 asks whether the Quick Window should support duplex (hands-free)
voice conversation. Prior to this decision, Sovrel only provided an opt-in,
half-duplex Push-to-Talk (PTT) workflow (`server/src/voiceStt.ts` and
`web/src/components/composer/ComposerVoicePtt.tsx`):

- Holding a button recorded audio and uploaded it to `/api/voice/transcribe`
  (or used browser Web Speech API).
- There was no voice activity detection (VAD), no text-to-speech (TTS), and no
  barge-in interruption.
- `server/src/voiceStt.ts` persisted user STT API keys in plaintext JSON inside
  SQLite `user_settings`.

Four repository constraints govern any duplex design:

1. **Turn-based coding CLIs (ADR 0017)**: The Quick Window connects to `codex`,
   `agy`, and `claude-code`, which accept turn-based text prompts and stream
   text/event responses. None of them natively ingest live PCM audio streams
   or support mid-utterance audio barge-in.
2. **Remote CSP boundary (ADR 0018)**: `REMOTE_CSP_POLICY` blocks direct browser
   WebRTC/WebSocket connections to arbitrary third-party endpoints. Any cloud
   streaming audio transport must transit the authenticated Gateway so API keys
   stay server-side and CSP stays strict.
3. **Quick Window auto-hide (`quick-window.json`)**: Unpinned Quick Windows
   hide on blur (`hide_on_blur_when_unpinned`). A continuous microphone session
   must never keep recording silently while the window is blurred, hidden, or
   tucked into the system tray.
4. **Encrypted secret storage**: Voice provider keys must match the AES-256-GCM
   envelope pattern established in `server/src/imageStudio/crypto.ts`, never
   plaintext storage.

## Options Considered

| Option | Latency & Barge-In | Codex / AGY / Claude CLI Fit | Complexity & Cost | CSP / Security |
| --- | --- | --- | --- | --- |
| **A. Phase 1 — Turn-based hands-free (VAD + encrypted STT + CLI turn + interruptible TTS)** | Medium (1.5–4s end-of-turn); TTS playback immediately interruptible | **Native fit** (reuses existing Quick Window send & transcript stream) | Low–medium; pay-per-utterance | Same-origin HTTP only; zero CSP widening |
| **B. Phase 2a — OpenAI Realtime API via Gateway WS proxy** | Low (300–600ms); true full-duplex | Requires separate voice model + explicit handoff/tool bridge to CLIs | High; continuous audio token billing | Requires same-origin Gateway WS relay |
| **C. Phase 2b — Gemini Live API via Gateway WS proxy** | Low (300–700ms); true full-duplex | Same (separate voice model + explicit handoff bridge) | Medium–high; continuous session billing | Requires same-origin Gateway WS relay |

## Decision

We adopt a phased architecture: **implement Option A (Phase 1 MVP) now** and
keep true full-duplex Live/Realtime relay as an opt-in **Phase 2** design.

### 1. Phase 1 MVP — Turn-Based Hands-Free Loop

The Phase 1 pipeline runs entirely inside the Quick Window over same-origin
HTTP endpoints:

1. Client-side WebAudio RMS energy VAD (`web/src/lib/voiceVad.ts`) detects
   speech start, end-of-turn silence, and barge-in during assistant playback.
2. Recorded speech segments upload to existing `POST /api/voice/transcribe`
   (encrypted API key, local Whisper CLI without auto-download, or browser STT).
3. Recognized text either inserts into the editable draft (default
   `autoSendEnabled: false`) or, when the user explicitly opts in, submits as a
   normal text turn through the existing Quick Window send handler.
4. Completed assistant text responses can be synthesized via `POST /api/voice/tts`
   (pluggable OpenAI-compatible `/audio/speech` proxy with SSRF/size/timeout
   guards) or browser `speechSynthesis` fallback. Playback is immediately
   cancellable via button click or VAD barge-in.

### 2. Phase 2 — Deferred Realtime / Live WebSocket Proxy

When true sub-second full-duplex voice is later requested, it must be delivered
as a separate mode behind its own opt-in flag:

- The browser opens a single **same-origin authenticated WebSocket** to the
  Gateway (preserving `REMOTE_CSP_POLICY` and CSRF/auth boundaries).
- The Gateway holds the upstream provider credentials (encrypted at rest via
  `server/src/voice/crypto.ts`), opens the Realtime or Gemini Live WS upstream,
  and relays bounded audio/control frames.
- Strict server-enforced session duration caps, silence auto-hangup, and usage
  meters bound continuous streaming cost.
- Because Realtime/Live models are distinct from coding CLIs, Phase 2 must
  expose an explicit user-confirmed "Handoff summary to coding CLI" action
  rather than granting the live voice model silent shell or write access.

### 3. Session Ownership

- Hands-free duplex state is owned by the active Quick Window tab
  (`session.identityKey` or `${tabId}:${mode}:${targetHostId}`).
- Switching tabs, closing tabs, starting a new chat, changing target Host, or
  disabling the feature immediately stops microphone capture, clears buffered
  utterance audio, and cancels in-flight TTS requests and playback.
- Server-side settings (`voice_stt_settings`, `voice_duplex_settings`) are
  strictly scoped per authenticated user (`requireUser` + global CSRF check).

### 4. AES-256-GCM Secret Encryption & Legacy Migration

- `server/src/voice/crypto.ts` encrypts both STT and TTS provider API keys at
  rest with AES-256-GCM using a 32-byte key derived via HKDF-SHA256 from the
  Gateway master secret (`loadSecret()`), with domain-separated salt/info
  (`sovrel:voice:salt:v1` / `sovrel-voice-api-key-v1`).
- Envelopes use the versioned format `v1.<iv_b64url>.<tag_b64url>.<ct_b64url>`
  matching `server/src/imageStudio/crypto.ts`.
- `server/src/voiceStt.ts` and `server/src/voice/duplexConfig.ts` store only
  `apiKeyEnc`/`ttsApiKeyEnc` and redacted last-4 hints (`apiKeyHint` /
  `ttsApiKeyHint`) in SQLite. Public API responses are write-only and never echo
  plaintext keys or ciphertext envelopes.
- Legacy plaintext `apiKey` rows are transparently encrypted on first read and
  rewritten without the plaintext field. Malformed or tampered envelopes fail
  closed (`500 api_key_decrypt_failed`) and never fall back to plaintext.
- Upstream error text is passed through `redactVoiceSecret()` before leaving the
  server.

### 5. Quick Window Focus-Loss & Tray Mic Safety

**Invariant: the Quick Window must NEVER silently record while hidden, blurred,
minimized, or in the system tray.**

- `QuickWindowDuplexVoice` attaches listeners for `window.blur`,
  `document.visibilitychange` (when `document.hidden === true`), `pagehide`, and
  component unmount.
- Any of those events immediately transitions the VAD state machine to
  `stopped`, stops every `MediaStreamTrack`, cancels pending TTS synthesis and
  playback, and surfaces a visible stop-reason indicator (e.g., stopped on focus
  loss).
- Regaining focus never auto-rearms the microphone; resuming requires an
  explicit user click.
- While active, a live status badge distinguishes `listening`, `speech`,
  `processing`, and `speaking` states.
- Native follow-up: when Tauri emits explicit window hide/tray events before Web
  DOM visibility updates, future desktop integration should call the same stop
  handler directly.

### 6. Silence, Duration, Turn, and Cost Guardrails

All voice features default to **OFF**:

- `enabled: false`, `ttsEnabled: false`, `autoSendEnabled: false`.
- `vadSilenceMs`: 300–5,000 ms (default `900` ms) auto-commit silence window.
- `vadThreshold`: 0.01–0.5 (default `0.035`) RMS energy threshold.
- `maxTurnDurationSec`: 5–180 s (default `45` s) hard cap per spoken turn.
- `idleAutoStopSec`: 15–600 s (default `90` s) auto-stop when silent.
- `maxSessionDurationMin`: 1–60 min (default `15` min) hard cap per session.
- `maxTurnsPerSession`: 1–100 (default `30`) turn cap to prevent runaway loops
  and billing surprises.
- TTS proxy limits (`server/src/voice/tts.ts`):
  - Input text capped at `2,000` characters (rejecting NUL/control bytes).
  - Upstream audio response capped at `5 MiB` (checked via `Content-Length` and
    streaming byte count).
  - Upstream timeout capped at `20,000 ms` and wired to client disconnect abort.
  - Redirects disabled (`redirect: "manual"`; 3xx responses rejected).
  - Content-Type allowlisted to `audio/*` or `application/octet-stream`.
  - Strict SSRF guard (`server/src/voice/urlPolicy.ts`) reusing
    `classifyIpAddress`: HTTPS required for non-loopback hosts; private, CGNAT,
    link-local/metadata, multicast, reserved, ULA, IPv4-mapped IPv6, NAT64,
    6to4, Teredo, and internal DNS suffixes are always rejected; loopback hosts
    are blocked unless `ttsAllowLoopbackEndpoint` is explicitly enabled. DNS
    resolution is validated before calling `fetch`.

> Note on DNS rebinding: pre-flight `dns.lookup` verification plus disabled
> redirects blocks static and redirect-based SSRF. Full IP-pinned socket
> transport remains a follow-up hardening item shared with other outbound
> HTTP proxies.

### 7. Hard Safety Invariant: Voice Never Auto-Approves

**Voice input, VAD auto-commit, and hands-free auto-send MUST NEVER auto-approve
file writes, shell commands, tool executions, permission requests, or Git
commits/merges/pushes.**

- `voiceAutoApproveAllowed` is a read-only invariant permanently fixed to
  `false`. Attempts to submit `voiceAutoApproveAllowed: true` to
  `PUT /api/voice/duplex-settings` are rejected with
  `400 voice_auto_approve_forbidden`.
- Even when `autoSendEnabled` is turned on for conversational turns, transcripts
  only flow through the standard text-turn submission path. Any tool or write
  approval prompt still demands an explicit manual UI confirmation.
- The Quick Window duplex UI renders a persistent notice stating this invariant
  whenever hands-free controls are visible.

## Consequences

- Users gain an opt-in, interruptible hands-free voice loop inside the Quick
  Window across Codex, AGY, and Claude Code without modifying CLI protocols or
  loosening `REMOTE_CSP_POLICY`.
- Existing plaintext STT API keys are automatically encrypted at rest on first
  access and never echoed back to clients.
- True sub-second Realtime/Live voice remains cleanly deferred behind Phase 2
  until billing, native tray event wiring, and CLI handoff UX are prioritized.
