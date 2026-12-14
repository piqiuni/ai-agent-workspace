import { createHash } from "node:crypto";
import { McpSkillsError } from "../../mcpSkills/fsFence.js";
import type { ReviewSummary } from "./summary.js";

const START = "<!-- sovrel-review:generated:start -->";
const END = "<!-- sovrel-review:generated:end -->";
const NOTES_START = "<!-- sovrel-review:notes:start -->";
const NOTES_END = "<!-- sovrel-review:notes:end -->";
export const reviewDigest = (value: string) => createHash("sha256").update(value).digest("hex");
const clean = (value: string) => value.replace(/[\r\n]/g, " ").replace(/[<>]/g, "");
const reference = (value: string) => `\`${value.replace(/`/g, "\\u0060")}\``;
const taskLink = (value: string) => `[${reference(value)}](?activity=plan&pmItem=${encodeURIComponent(value)})`;
const documentLink = (projectId: string, relative: string, value: string) =>
  `[${reference(value)}](/api/projects/${encodeURIComponent(projectId)}/pm/documents/content?path=${encodeURIComponent(relative)})`;

function range(content: string, start: string, end: string): [number, number] | null {
  const a = content.indexOf(start);
  const b = content.indexOf(end);
  if (a === -1 && b === -1) return null;
  if (a < 0 || b < a || content.indexOf(start, a + start.length) !== -1
    || content.indexOf(end, b + end.length) !== -1) {
    throw new McpSkillsError("Review markers were edited; compare the document manually", 409, "review_markers_conflict");
  }
  return [a, b + end.length];
}

export function reviewNotes(content: string): string {
  const found = range(content, NOTES_START, NOTES_END);
  return found ? content.slice(found[0] + NOTES_START.length, found[1] - NOTES_END.length)
    .replace(/^\r?\n/, "").replace(/\r?\n$/, "") : "";
}

function generated(summary: ReviewSummary): string {
  const lines = [
    "## Period",
    `${summary.period.startDate} / ${summary.period.endDate} (exclusive), ${summary.period.timeZone}`,
    "",
    "## Human-accepted tasks",
    ...summary.acceptedTasks.map(task => `- ${clean(task.title ?? "Unavailable task")} ${taskLink(task.reference)}`
      + `; acceptance: ${task.events.map(event => reference(event.eventId)).join(", ")}`
      + (task.available ? "" : "; source unavailable")),
    ...(summary.acceptedTasks.length ? [] : ["No human-accepted tasks in this period."]),
    "",
    "## Acceptance revocations",
    ...summary.revocations.map(event => `- ${reference(event.targetRef)}: ${reference(event.eventId)}`
      + ` revokes ${reference(event.targetAcceptEventId!)} at ${new Date(event.at).toISOString()}`),
    ...(summary.revocations.length ? [] : ["No acceptance revocations in this period."]),
    "",
    "## Metric changes",
    ...summary.metricChanges.map(metric => `- ${clean(metric.title)} ${documentLink(summary.projectId, metric.path, metric.reference)}: `
      + `${JSON.stringify(metric.before?.value ?? null)} -> ${JSON.stringify(metric.after?.value ?? null)}`
      + `; events: ${metric.events.map(event => reference(event.eventId)).join(", ")}`
      + (metric.available ? "" : "; source unavailable")),
    ...(summary.metricChanges.length ? [] : ["No recorded metric changes in this period."]),
    "",
    "## Current blockers (snapshot, not period history)",
    ...summary.blockers.map(task => `- ${clean(task.title)} ${taskLink(task.reference)}`),
    ...(summary.blockers.length ? [] : ["No current blocked tasks."]),
    "",
    "## Artifact references",
    ...summary.artifacts.map(artifact => `- ${reference(artifact.reference)}`
      + (artifact.available ? "" : "; source availability unverified")),
    ...(summary.artifacts.length ? [] : ["No accepted artifact references."]),
    "",
    "## Missing data and diagnostics",
    ...summary.unavailable.map(ref => `- Source unavailable or unverified: ${reference(ref)}`),
    ...summary.diagnostics.map(detail => `- ${clean(detail)}`),
    ...(!summary.unavailable.length && !summary.diagnostics.length ? ["No missing data reported."] : []),
  ];
  return `${START}\n${lines.join("\n")}\n${END}`;
}

/** Only managed ranges change. All prose outside them is retained byte-for-byte. */
export function renderReviewDraft(summary: ReviewSummary, existing: string | null, notes?: string) {
  let content = existing ?? "# Project review draft\n";
  const managed = range(content, START, END);
  const manual = range(content, NOTES_START, NOTES_END);
  if (managed && manual && managed[0] < manual[1] && manual[0] < managed[1]) {
    throw new McpSkillsError("Review ranges overlap", 409, "review_markers_conflict");
  }
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const block = generated(summary).replace(/\n/g, eol);
  content = managed ? content.slice(0, managed[0]) + block + content.slice(managed[1])
    : `${content}${content.endsWith("\n") ? "" : eol}${eol}${block}${eol}`;
  const retainedNotes = notes ?? reviewNotes(content);
  if (typeof retainedNotes !== "string" || Buffer.byteLength(retainedNotes) > 64 * 1024
    || [START, END, NOTES_START, NOTES_END].some(marker => retainedNotes.includes(marker))) {
    throw new McpSkillsError("Invalid review notes", 400, "validation_failed");
  }
  const notesRange = range(content, NOTES_START, NOTES_END);
  const noteBlock = `${NOTES_START}${eol}${retainedNotes}${eol}${NOTES_END}`;
  if (notes !== undefined || !notesRange) {
    content = notesRange ? content.slice(0, notesRange[0]) + noteBlock + content.slice(notesRange[1])
      : `${content}${eol}## Human notes${eol}${noteBlock}${eol}`;
  }
  return { content, notes: retainedNotes, changed: content !== existing,
    comparison: { before: existing, after: content } };
}
