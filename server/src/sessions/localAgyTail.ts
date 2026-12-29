import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { getSessionSpeed, recordSpeedEvent } from "../usage/speedTracker.js";
import { loadAgySummaryDbRow } from "./localSessionUtils.js";
import {
  applyLocalAgyTranscriptLine,
  buildLocalAgyReadResult,
  createLocalAgyTranscriptState,
  evaluateLocalAgyRuntimeActivity,
  isLocalAgyHubTurnActive,
  isWithinLocalAgyHubGraceWindow,
  MAX_AGY_FULL_TRANSCRIPT_BYTES,
  readAgyTranscriptLinesBounded,
  resolveLocalAgyBrainDir,
  resolveLocalAgyTranscriptFile,
  subscribeLocalAgyHubActivity,
  subscribeLocalAgyTurnErrors,
  type LocalAgySessionSummary,
  type LocalAgyTranscriptState,
  type ResolvedTranscriptFile,
} from "./localAgySessions.js";
import type { SessionReadResult, SessionUsage, TranscriptTurn } from "./types.js";

const INITIAL_MAX_BYTES = MAX_AGY_FULL_TRANSCRIPT_BYTES;
const INCREMENTAL_CHUNK_BYTES = 64 * 1024;
const MAX_INCREMENTAL_READ_BYTES = 4 * 1024 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 1_200;
const IDLE_STATUS_CHECK_INTERVAL_MS = 6_000;
const WATCH_DEBOUNCE_MS = 120;

export interface LocalAgyTailOptions {
  conversationId: string;
  brainDir?: string;
  paseoDir?: string;
  turns?: number;
  pollIntervalMs?: number;
  enrichSession?: (session: LocalAgySessionSummary) => LocalAgySessionSummary;
  now?: () => number;
}

export interface LocalAgyTailTickResult {
  reset: boolean;
  grew: boolean;
  changedTurns: TranscriptTurn[];
  statusChanged: boolean;
  usageChanged: boolean;
  snapshot: SessionReadResult & { session: LocalAgySessionSummary };
}

/**
 * Stateful incremental tailer over one local AGY `transcript.jsonl`.
 * Keeps exact byte offset + UTF-8 carry so each live update only parses newly
 * appended lines rather than re-reading the whole conversation file.
 */
export class LocalAgyTranscriptTailer {
  private readonly turnsLimit: number;
  private readonly brainDir?: string;
  private readonly paseoDir?: string;
  private readonly enrichSession?: (session: LocalAgySessionSummary) => LocalAgySessionSummary;
  private readonly nowFn: () => number;
  private file: ResolvedTranscriptFile;

  private state: LocalAgyTranscriptState;
  private byteOffset = 0;
  private lastMtimeMs = 0;
  private lastSize = 0;
  private lastHubGrowthAt: number | null = null;
  private lastExternalGrowthAt: number | null = null;
  private carry = "";
  private decoder = new StringDecoder("utf8");
  private lastStatusKey = "";
  private lastUsageSig = "";
  private lastIdleStatusCheckAt = 0;

  constructor(options: LocalAgyTailOptions) {
    this.turnsLimit = Math.min(Math.max(Number(options.turns ?? 80) || 80, 1), 200);
    this.brainDir = options.brainDir;
    this.paseoDir = options.paseoDir;
    this.enrichSession = options.enrichSession;
    this.nowFn = options.now ?? (() => Date.now());
    this.file = resolveLocalAgyTranscriptFile(options.conversationId, { brainDir: this.brainDir });
    this.state = createLocalAgyTranscriptState(this.file.conversationId);
    this.loadFull();
  }

  get filePath(): string {
    return this.file.filePath;
  }

  get conversationId(): string {
    return this.file.conversationId;
  }

  get hubGrowthAt(): number | null {
    return this.lastHubGrowthAt;
  }

  get externalGrowthAt(): number | null {
    return this.lastExternalGrowthAt;
  }

  private recordGrowth(at: number): void {
    if (
      isLocalAgyHubTurnActive(this.file.conversationId) ||
      isWithinLocalAgyHubGraceWindow(this.file.conversationId, at)
    ) {
      this.lastHubGrowthAt = at;
    } else {
      this.lastExternalGrowthAt = at;
    }
  }

  private loadFull(): void {
    const stat = fs.statSync(this.file.filePath);
    const brainRoot = resolveLocalAgyBrainDir(this.brainDir);
    const dbMeta = loadAgySummaryDbRow(brainRoot, this.file.conversationId);
    this.state = createLocalAgyTranscriptState(this.file.conversationId, dbMeta);
    this.carry = "";
    this.decoder = new StringDecoder("utf8");
    this.lastMtimeMs = Math.round(stat.mtimeMs);
    this.lastSize = stat.size;
    this.byteOffset = stat.size;
    readAgyTranscriptLinesBounded(
      this.file.filePath,
      stat.size,
      (rawLine) => {
        applyLocalAgyTranscriptLine(this.state, rawLine);
      },
      INITIAL_MAX_BYTES,
    );
  }

  private buildSnapshot(): SessionReadResult & { session: LocalAgySessionSummary } {
    const raw = buildLocalAgyReadResult(
      this.state,
      { mtimeMs: this.lastMtimeMs, size: this.lastSize },
      {
        turns: this.turnsLimit,
        lastExternalGrowthAt: this.lastExternalGrowthAt,
        paseoDir: this.paseoDir,
        now: this.nowFn(),
      },
    );
    const session = this.enrichSession ? this.enrichSession(raw.session) : raw.session;
    return { ...raw, session };
  }

  initialSnapshot(): SessionReadResult & { session: LocalAgySessionSummary } {
    const snap = this.buildSnapshot();
    this.lastStatusKey = `${snap.session.status}:${snap.session.liveOwner ?? ""}:${snap.session.externalBusy ? "1" : "0"}`;
    this.lastUsageSig = snap.usage ? JSON.stringify(snap.usage) : "";
    this.lastIdleStatusCheckAt = this.nowFn();
    return snap;
  }

  poll(): LocalAgyTailTickResult | null {
    let upgradedToFull = false;
    if (path.basename(this.file.filePath) === "transcript.jsonl") {
      try {
        const latest = resolveLocalAgyTranscriptFile(this.file.conversationId, {
          brainDir: this.brainDir,
        });
        if (latest.filePath !== this.file.filePath && latest.size > 0) {
          this.file = latest;
          upgradedToFull = true;
        }
      } catch {
        /* stay on current transcript file */
      }
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.file.filePath);
    } catch {
      return null;
    }

    const mtimeMs = Math.round(stat.mtimeMs);
    const size = stat.size;
    let reset = false;
    let grew = false;
    const touchedTurnIds = new Set<string>();

    if (upgradedToFull || size < this.byteOffset) {
      this.loadFull();
      this.recordGrowth(this.nowFn());
      reset = true;
      grew = true;
    } else if (size > this.byteOffset) {
      const toRead = Math.min(size - this.byteOffset, MAX_INCREMENTAL_READ_BYTES);
      const startOffset = size - this.byteOffset > MAX_INCREMENTAL_READ_BYTES
        ? size - MAX_INCREMENTAL_READ_BYTES
        : this.byteOffset;
      const dropFirstPartial = startOffset > this.byteOffset;
      if (dropFirstPartial) {
        this.carry = "";
        this.decoder = new StringDecoder("utf8");
      }
      const fd = fs.openSync(this.file.filePath, "r");
      try {
        const buf = Buffer.allocUnsafe(Math.min(INCREMENTAL_CHUNK_BYTES, Math.max(toRead, 1)));
        let cursor = startOffset;
        let dropped = !dropFirstPartial;
        while (cursor < size) {
          const readBytes = fs.readSync(fd, buf, 0, Math.min(buf.length, size - cursor), cursor);
          if (readBytes <= 0) break;
          cursor += readBytes;
          const chunk = this.carry + this.decoder.write(buf.subarray(0, readBytes));
          let idx = 0;
          while (true) {
            const nl = chunk.indexOf("\n", idx);
            if (nl < 0) break;
            const line = chunk.slice(idx, nl);
            idx = nl + 1;
            if (!dropped) { dropped = true; continue; }
            const applied = applyLocalAgyTranscriptLine(this.state, line);
            if (applied.touchedTurnId) touchedTurnIds.add(applied.touchedTurnId);
          }
          this.carry = chunk.slice(idx);
        }
        // If a complete JSON object sits at EOF without trailing newline yet, don't parse until newline
        // unless the line clearly ends with '}' and parses cleanly; otherwise hold in carry.
        if (this.carry.trim().endsWith("}")) {
          const trimmedCarry = this.carry.trim();
          try {
            JSON.parse(trimmedCarry);
            const applied = applyLocalAgyTranscriptLine(this.state, trimmedCarry);
            if (applied.touchedTurnId) touchedTurnIds.add(applied.touchedTurnId);
            this.carry = "";
          } catch {
            /* incomplete JSON line; wait for next write */
          }
        }
        this.byteOffset = cursor;
      } finally {
        fs.closeSync(fd);
      }
      this.lastMtimeMs = mtimeMs;
      this.lastSize = size;
      this.recordGrowth(this.nowFn());
      grew = true;
    }

    const fileChanged = reset || grew || mtimeMs !== this.lastMtimeMs;
    if (mtimeMs !== this.lastMtimeMs) {
      this.lastMtimeMs = mtimeMs;
    }

    if (!fileChanged) {
      const now = this.nowFn();
      const wasIdle =
        !this.lastStatusKey.startsWith("running:") &&
        !this.lastStatusKey.endsWith(":1");
      if (wasIdle && now - this.lastIdleStatusCheckAt < IDLE_STATUS_CHECK_INTERVAL_MS) {
        return null;
      }
      const activity = evaluateLocalAgyRuntimeActivity({
        conversationId: this.state.conversationId,
        fileMtimeMs: this.lastMtimeMs,
        hasOpenTurn: this.state.hasOpenTurn,
        lastExternalGrowthAt: this.lastExternalGrowthAt,
        paseoDir: this.paseoDir,
        now,
      });
      this.lastIdleStatusCheckAt = now;
      const nextStatusKey = `${activity.status}:${activity.liveOwner ?? ""}:${activity.externalBusy ? "1" : "0"}`;
      if (nextStatusKey === this.lastStatusKey) {
        return null;
      }
    }

    const snapshot = this.buildSnapshot();
    const statusKey = `${snapshot.session.status}:${snapshot.session.liveOwner ?? ""}:${snapshot.session.externalBusy ? "1" : "0"}`;
    const statusChanged = statusKey !== this.lastStatusKey;
    this.lastStatusKey = statusKey;
    this.lastIdleStatusCheckAt = this.nowFn();

    const usageSig = snapshot.usage ? JSON.stringify(snapshot.usage) : "";
    const usageChanged = usageSig !== this.lastUsageSig;
    this.lastUsageSig = usageSig;

    if (!reset && !grew && !statusChanged && !usageChanged) {
      return null;
    }

    const changedTurns = reset
      ? snapshot.turns
      : statusChanged && touchedTurnIds.size === 0 && snapshot.turns.length > 0
        ? [snapshot.turns.at(-1)!]
        : snapshot.turns.filter((turn) => touchedTurnIds.has(turn.id));

    return { reset, grew, changedTurns, statusChanged, usageChanged, snapshot };
  }
}

export interface StartLocalAgyStreamOptions extends LocalAgyTailOptions {
  userId: string;
  hostId: string;
  hostName: string;
  send: (event: string, data: unknown) => void;
}

/**
 * Starts a real-time SSE tail over a local AGY conversation using lightweight
 * `fs.watch` + 1.2s `stat` fallback and live token/speed reporting.
 */
export function startLocalAgyLiveTail(options: StartLocalAgyStreamOptions): {
  initial: SessionReadResult & { session: LocalAgySessionSummary };
  stop: () => void;
} {
  const tailer = new LocalAgyTranscriptTailer(options);
  const initial = tailer.initialSnapshot();
  const sessionId = `agy:${tailer.conversationId}`;
  let closed = false;
  let debounceTimer: NodeJS.Timeout | null = null;

  const enrichUsageWithSpeed = (
    usage: SessionUsage | null | undefined,
    session: LocalAgySessionSummary,
  ): SessionUsage | null => {
    recordSpeedEvent({
      userId: options.userId,
      hostId: options.hostId,
      hostName: options.hostName,
      provider: "agy",
      sessionId,
      model: usage?.model ?? session.model,
      cumulativeOutputTokens: usage?.outputTokens ?? null,
      cumulativeTotalTokens: usage?.totalTokens ?? null,
      active: session.status === "running",
    });
    if (!usage) return null;
    const liveSpeed =
      session.status === "running"
        ? getSessionSpeed(options.userId, options.hostId, "agy", sessionId)
        : null;
    if (liveSpeed && liveSpeed.currentTps > 0) {
      return { ...usage, tokensPerSecond: liveSpeed.currentTps };
    }
    return usage;
  };

  const initialUsage = enrichUsageWithSpeed(initial.usage, initial.session);
  const initialPayload = { ...initial, usage: initialUsage };
  options.send("meta", { session: initialPayload.session });
  options.send("snapshot", initialPayload);
  if (initialUsage) options.send("usage", initialUsage);

  const flush = (): void => {
    if (closed) return;
    const tick = tailer.poll();
    if (!tick) return;
    const enrichedUsage = enrichUsageWithSpeed(tick.snapshot.usage, tick.snapshot.session);
    const snapshotWithUsage = { ...tick.snapshot, usage: enrichedUsage };

    if (tick.statusChanged) {
      options.send("status", {
        threadId: sessionId,
        status: snapshotWithUsage.session.status,
      });
      options.send("meta", { session: snapshotWithUsage.session });
    }

    if (tick.reset) {
      options.send("snapshot", snapshotWithUsage);
    } else if (tick.changedTurns.length > 0) {
      options.send("patch", {
        session: snapshotWithUsage.session,
        turns: tick.changedTurns,
      });
    }

    if ((tick.usageChanged || tick.grew) && enrichedUsage) {
      options.send("usage", enrichedUsage);
    }
  };

  const scheduleFlush = (): void => {
    if (closed || debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      flush();
    }, WATCH_DEBOUNCE_MS);
  };

  let watcher: fs.FSWatcher | null = null;
  try {
    const dir = path.dirname(tailer.filePath);
    const base = path.basename(tailer.filePath).toLowerCase();
    watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
      if (!filename || String(filename).toLowerCase() === base) {
        scheduleFlush();
      }
    });
    watcher.on("error", () => {
      /* fallback stat timer continues seamlessly */
    });
  } catch {
    /* fs.watch unavailable on this filesystem; stat timer handles it */
  }

  const unsubHub = subscribeLocalAgyHubActivity(tailer.conversationId, () => {
    flush();
  });

  const unsubErrors = subscribeLocalAgyTurnErrors(tailer.conversationId, (event) => {
    if (closed) return;
    options.send("warning", {
      message: event.message,
      code: event.code,
      threadId: sessionId,
      at: event.at,
    });
    options.send("error", {
      message: event.message,
      code: event.code,
      threadId: sessionId,
      at: event.at,
    });
  });

  const pollTimer = setInterval(
    flush,
    Math.max(250, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS),
  );

  return {
    initial: initialPayload,
    stop: () => {
      if (closed) return;
      closed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      clearInterval(pollTimer);
      unsubHub();
      unsubErrors();
      try { watcher?.close(); } catch { /* ignore */ }
    },
  };
}
