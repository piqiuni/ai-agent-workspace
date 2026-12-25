import crypto from "node:crypto";
import {
  formatTimestampMs,
  MeetingError,
  type MeetingActionItem,
  type MeetingActionPriority,
  type MeetingAnalysis,
  type MeetingDecision,
  type MeetingPromoteToPlanPayload,
  type MeetingSegment,
  type MeetingSpeaker,
  type MeetingSpeakerStat,
  type MeetingSummaryPublic,
} from "./types.js";

const DECISION_PATTERNS: readonly RegExp[] = [
  /\b(decided|agreed|decision|approved|conclusion|confirmed|finalized|resolved to|we will ship|let's go with)\b/i,
  /(决定|达成一致|确认采用|敲定|通过方案|结论|最终确定|同意按)/,
];

const ACTION_PATTERNS: readonly RegExp[] = [
  /\b(action item|todo|follow up|will send|will prepare|will update|will create|will check|owner:|assigned to|deadline|by (monday|tuesday|wednesday|thursday|friday|tomorrow|next week|eod))\b/i,
  /(待办|行动项|跟进|负责|明天前|本周内|下周|需要完成|请.*处理|我来.*|会后.*)/,
];

const HIGH_PRIORITY_PATTERN = /\b(urgent|asap|blocker|critical|p0|immediately|today)\b|(紧急|阻塞|立即|今天|高优)/i;
const LOW_PRIORITY_PATTERN = /\b(later|nice to have|backlog|optional|eventually|sometime)\b|(稍后|低优|可选|后续再看)/i;

const STOP_WORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "will", "would",
  "could", "should", "about", "there", "their", "what", "when", "where", "which",
  "your", "been", "were", "into", "then", "than", "just", "also", "very", "like",
  "going", "know", "think", "yeah", "okay", "right", "well", "some", "need",
  "我们", "你们", "他们", "这个", "那个", "一下", "可以", "就是", "还是", "没有",
  "因为", "所以", "然后", "但是", "现在", "如果", "需要", "已经", "觉得", "开始",
]);

function inferPriority(text: string): MeetingActionPriority {
  if (HIGH_PRIORITY_PATTERN.test(text)) return "high";
  if (LOW_PRIORITY_PATTERN.test(text)) return "low";
  return "medium";
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?。！？；;])\s+|\n+/)
    .map((item) => item.trim())
    .filter((item) => item.length >= 6);
}

function extractTopics(segments: readonly MeetingSegment[], limit = 5): string[] {
  const counts = new Map<string, number>();
  for (const segment of segments) {
    const matches = segment.text.toLowerCase().match(/[a-z][a-z0-9_-]{3,}|[\u4e00-\u9fff]{2,4}/g) ?? [];
    for (const token of matches) {
      if (STOP_WORDS.has(token)) continue;
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .slice(0, limit)
    .map(([token]) => token);
}

function computeSpeakerStats(
  segments: readonly MeetingSegment[],
  speakerById: ReadonlyMap<string, MeetingSpeaker>,
): MeetingSpeakerStat[] {
  const bucket = new Map<string, { segmentCount: number; durationMs: number; charCount: number }>();
  for (const seg of segments) {
    const current = bucket.get(seg.speakerId) ?? {
      segmentCount: 0,
      durationMs: 0,
      charCount: 0,
    };
    current.segmentCount += 1;
    current.durationMs += Math.max(0, seg.endMs - seg.startMs);
    current.charCount += seg.text.trim().length;
    bucket.set(seg.speakerId, current);
  }
  const totalDuration = [...bucket.values()].reduce((acc, item) => acc + item.durationMs, 0);
  const totalChars = [...bucket.values()].reduce((acc, item) => acc + item.charCount, 0);
  return [...bucket.entries()]
    .map(([speakerId, item]) => {
      const share =
        totalDuration > 0
          ? (item.durationMs / totalDuration) * 100
          : totalChars > 0
            ? (item.charCount / totalChars) * 100
            : 0;
      return {
        speakerId,
        label: speakerById.get(speakerId)?.label ?? speakerId,
        segmentCount: item.segmentCount,
        durationMs: item.durationMs,
        charCount: item.charCount,
        sharePercent: Math.round(share * 10) / 10,
      };
    })
    .sort((a, b) => b.durationMs - a.durationMs || b.charCount - a.charCount);
}

/**
 * Deterministic, local-first meeting analysis extracting summary, speaker
 * participation metrics, decisions, and action items without implicit cloud
 * LLM transmission.
 */
export function analyzeMeetingTranscript(
  meeting: Pick<MeetingSummaryPublic, "title" | "durationMs">,
  segments: readonly MeetingSegment[],
  speakers: readonly MeetingSpeaker[],
  now = Date.now(),
): MeetingAnalysis {
  if (segments.length === 0) {
    throw new MeetingError(400, "no_transcript", "Cannot analyze a meeting with no transcript segments");
  }
  const speakerById = new Map(speakers.map((s) => [s.id, s]));
  const speakerStats = computeSpeakerStats(segments, speakerById);
  const decisions: MeetingDecision[] = [];
  const actionItems: MeetingActionItem[] = [];
  const seenDecisions = new Set<string>();
  const seenActions = new Set<string>();

  for (const seg of segments) {
    const sentences = splitSentences(seg.text);
    const candidates = sentences.length > 0 ? sentences : [seg.text.trim()];
    const speakerLabel = speakerById.get(seg.speakerId)?.label ?? seg.speakerId;

    for (const sentence of candidates) {
      if (!sentence) continue;
      const key = sentence.toLowerCase().slice(0, 120);
      if (
        decisions.length < 30 &&
        DECISION_PATTERNS.some((pattern) => pattern.test(sentence)) &&
        !seenDecisions.has(key)
      ) {
        seenDecisions.add(key);
        decisions.push({
          id: `dec-${crypto.createHash("sha256").update(`${seg.seq}:${sentence}`).digest("hex").slice(0, 10)}`,
          text: sentence.slice(0, 400),
          speakerId: seg.speakerId,
          timestampMs: seg.startMs,
        });
      }
      if (
        actionItems.length < 50 &&
        ACTION_PATTERNS.some((pattern) => pattern.test(sentence)) &&
        !seenActions.has(key)
      ) {
        seenActions.add(key);
        const cleanTitle = sentence
          .replace(/^(action item|todo)\s*[:：-]\s*/i, "")
          .replace(/^(待办|行动项)\s*[:：-]\s*/, "")
          .trim()
          .slice(0, 140);
        actionItems.push({
          id: `act-${crypto.createHash("sha256").update(`${seg.seq}:${sentence}`).digest("hex").slice(0, 10)}`,
          title: cleanTitle || sentence.slice(0, 140),
          detail: sentence.slice(0, 500),
          ownerSpeakerId: seg.speakerId,
          ownerLabel: speakerLabel,
          timestampMs: seg.startMs,
          priority: inferPriority(sentence),
        });
      }
    }
  }

  const topics = extractTopics(segments);
  const effectiveDuration =
    meeting.durationMs > 0
      ? meeting.durationMs
      : Math.max(...segments.map((s) => s.endMs), 0);
  const leadSpeaker = speakerStats[0];
  const openingSnippet = segments
    .slice(0, 2)
    .map((s) => s.text.trim())
    .join(" ")
    .slice(0, 220);

  const summaryParts = [
    `${meeting.title} (${formatTimestampMs(effectiveDuration)}, ${speakerStats.length} speaker(s), ${segments.length} segment(s)).`,
    leadSpeaker
      ? `Most active speaker: ${leadSpeaker.label} (${leadSpeaker.sharePercent}%).`
      : "",
    decisions.length > 0 ? `Detected ${decisions.length} decision(s).` : "",
    actionItems.length > 0 ? `Detected ${actionItems.length} action item(s).` : "",
    openingSnippet ? `Opening context: "${openingSnippet}"` : "",
  ].filter(Boolean);

  return {
    summary: summaryParts.join(" "),
    topics,
    speakerStats,
    decisions,
    actionItems,
    analyzedAt: now,
  };
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

export function safeMarkdownFilename(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return `${slug || "meeting-notes"}.md`;
}

/** Exports meeting notes as sanitized Markdown with no secrets or local paths. */
export function exportMeetingMarkdown(
  meeting: MeetingSummaryPublic,
  segments: readonly MeetingSegment[],
  speakers: readonly MeetingSpeaker[],
  analysis: MeetingAnalysis | null,
): string {
  const speakerById = new Map(speakers.map((s) => [s.id, s.label]));
  const lines: string[] = [
    `# ${meeting.title}`,
    "",
    `- Date: ${new Date(meeting.createdAt).toISOString()}`,
    `- Duration: ${formatTimestampMs(meeting.durationMs)}`,
    `- Language: ${meeting.language || "auto"}`,
    `- Speakers: ${speakers.map((s) => s.label).join(", ") || "Unknown"}`,
    `- Source: ${meeting.sourceKind}`,
    "",
  ];

  if (analysis) {
    lines.push("## Summary", "", analysis.summary, "");
    if (analysis.topics.length > 0) {
      lines.push(`**Topics:** ${analysis.topics.join(", ")}`, "");
    }
    if (analysis.decisions.length > 0) {
      lines.push("## Decisions", "");
      for (const dec of analysis.decisions) {
        const who = dec.speakerId ? (speakerById.get(dec.speakerId) ?? dec.speakerId) : "";
        const prefix = who ? `${who} ` : "";
        lines.push(`- [${formatTimestampMs(dec.timestampMs)}] ${prefix}${dec.text}`);
      }
      lines.push("");
    }
    if (analysis.actionItems.length > 0) {
      lines.push("## Action Items", "");
      lines.push("| Time | Owner | Priority | Task |");
      lines.push("| --- | --- | --- | --- |");
      for (const item of analysis.actionItems) {
        lines.push(
          `| ${formatTimestampMs(item.timestampMs)} | ${escapeMarkdownCell(item.ownerLabel ?? "Unassigned")} | ${item.priority} | ${escapeMarkdownCell(item.title)} |`,
        );
      }
      lines.push("");
    }
  }

  lines.push("## Transcript", "");
  if (segments.length === 0) {
    lines.push("_No transcript segments available._", "");
  } else {
    for (const seg of segments) {
      const label = speakerById.get(seg.speakerId) ?? seg.speakerId;
      lines.push(`**[${formatTimestampMs(seg.startMs)}] ${label}:** ${seg.text}`, "");
    }
  }
  return lines.join("\n");
}

/**
 * Builds an explicit human-confirmed Project Plan intake payload from a
 * meeting action item. Fails closed unless `confirmed === true`.
 */
export function buildPromoteToPlanPayload(
  meeting: MeetingSummaryPublic,
  actionItem: MeetingActionItem,
  options: {
    confirmed?: unknown;
    projectId?: string | null;
    mode?: "inbox" | "new";
    now?: number;
  },
): MeetingPromoteToPlanPayload {
  if (options.confirmed !== true) {
    throw new MeetingError(
      400,
      "confirmation_required",
      "Promoting a meeting action item to Project Plan requires explicit human confirmation",
    );
  }
  const mode = options.mode === "new" ? "new" : "inbox";
  const projectId =
    typeof options.projectId === "string" && options.projectId.trim()
      ? options.projectId.trim().slice(0, 128)
      : null;
  const confirmedAt = new Date(options.now ?? Date.now()).toISOString();
  const stamp = formatTimestampMs(actionItem.timestampMs);
  const operationId = `meeting-plan-${meeting.id.slice(0, 12)}-${actionItem.id}`;
  const snapshotLines = [
    `Source meeting: ${meeting.title}`,
    `Timestamp: [${stamp}]`,
    `Owner: ${actionItem.ownerLabel ?? "Unassigned"}`,
    `Priority: ${actionItem.priority}`,
    "",
    actionItem.detail,
  ];
  return {
    operationId,
    projectId,
    mode,
    title: actionItem.title.slice(0, 200),
    snapshot: snapshotLines.join("\n").slice(0, 4000),
    source: {
      kind: "meeting",
      meetingId: meeting.id,
      actionItemId: actionItem.id,
      speakerLabel: actionItem.ownerLabel,
      timestampMs: actionItem.timestampMs,
      confirmedAt,
    },
    intakeEndpoint: projectId ? `/api/projects/${encodeURIComponent(projectId)}/pm/chat-intake` : null,
  };
}
