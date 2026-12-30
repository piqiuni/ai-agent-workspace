const INTERNAL_WRAPPER_TAG_NAMES =
  "chat-history-summary|chat_history_summary|CONTEXT_SUMMARY|SYSTEM_MESSAGE|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|EPHEMERAL_MESSAGE|environment_context|user_instructions|instructions|permissions\\s+instructions|collaboration_mode|system_instruction|AGENTS_MD|turn_aborted|skill|attached_files|image|system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|command-name|command-message|command-args";

const USER_REQUEST_BLOCK_RE = /<USER_REQUEST\b[^>]*>([\s\S]*?)<\/USER_REQUEST\s*>/i;
const USER_REQUEST_TAG_RE = /<\/?USER_REQUEST\b[^>]*>/gi;
const PAIRED_WRAPPER_RE = new RegExp(
  `<(${INTERNAL_WRAPPER_TAG_NAMES})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`,
  "gi",
);
const LEADING_UNCLOSED_WRAPPER_RE = new RegExp(
  `^\\s*<(?:${INTERNAL_WRAPPER_TAG_NAMES})\\b[^>]*>[\\s\\S]*$`,
  "i",
);
const LEADING_CLOSING_WRAPPER_RE = new RegExp(
  `^\\s*<\\/(?:${INTERNAL_WRAPPER_TAG_NAMES})\\s*>`,
  "i",
);
const LINE_UNCLOSED_WRAPPER_RE = new RegExp(
  `^<(?:${INTERNAL_WRAPPER_TAG_NAMES})\\b[^>]*>`,
  "i",
);
const STRAY_CLOSING_WRAPPER_RE = new RegExp(
  `<\\/(?:${INTERNAL_WRAPPER_TAG_NAMES})\\s*>`,
  "gi",
);
const HARNESS_PREAMBLE_RE = /^#\s*AGENTS\.md\s+instructions\b/i;
const HANDOFF_HEADER_PREFIX = "[Cross-Agent Handoff Context]";
const NEXT_TURN_MARKER_RE = /^###\s+Next Turn Instruction\s*$/im;

export function stripHandoffEnvelope(raw: string): string {
  let text = raw;
  for (let i = 0; i < 4; i += 1) {
    const trimmed = text.trimStart();
    if (!trimmed.startsWith(HANDOFF_HEADER_PREFIX)) break;
    const match = NEXT_TURN_MARKER_RE.exec(trimmed);
    if (!match) return "";
    text = trimmed.slice(match.index + match[0].length).replace(/^\r?\n/, "").trim();
  }
  return text;
}

function stripPairedWrapperBlocks(input: string): string {
  let current = input;
  for (let i = 0; i < 4; i += 1) {
    const next = current.replace(PAIRED_WRAPPER_RE, " ");
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * Strips internal XML/compaction wrapper blocks (`<chat-history-summary>`,
 * `<CONTEXT_SUMMARY>`, `<SYSTEM_MESSAGE>`, `<ADDITIONAL_METADATA>`, etc.) and
 * unclosed leading wrapper tags while preserving inner `<USER_REQUEST>` text.
 */
export function stripInternalXmlWrappers(raw: string): string {
  if (!raw) return "";
  let text = stripHandoffEnvelope(raw);
  text = stripPairedWrapperBlocks(text);
  const userRequestMatch = text.match(USER_REQUEST_BLOCK_RE);
  if (userRequestMatch?.[1] !== undefined) {
    text = stripPairedWrapperBlocks(userRequestMatch[1]);
  }
  text = text
    .replace(USER_REQUEST_TAG_RE, " ")
    .replace(STRAY_CLOSING_WRAPPER_RE, " ");
  while (LEADING_CLOSING_WRAPPER_RE.test(text)) {
    text = text.replace(LEADING_CLOSING_WRAPPER_RE, "");
  }
  text = text.replace(LEADING_UNCLOSED_WRAPPER_RE, "").trim();
  return text;
}

export function extractCleanSessionTitleText(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || !raw) return null;
  const cleaned = stripInternalXmlWrappers(raw);
  if (!cleaned) return null;
  const line = cleaned
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find(
      (entry) =>
        entry.length > 0 &&
        !entry.startsWith("<") &&
        !LINE_UNCLOSED_WRAPPER_RE.test(entry) &&
        !HARNESS_PREAMBLE_RE.test(entry),
    );
  if (!line) return null;
  const collapsed = line.replace(/\s+/g, " ").trim();
  return collapsed.length > 0 ? collapsed : null;
}

export function sanitizeTitleOrNull(
  raw: string | null | undefined,
  maxChars = 140,
): string | null {
  const cleaned = extractCleanSessionTitleText(raw);
  if (!cleaned) return null;
  return cleaned.slice(0, maxChars);
}

export function isHarnessTitlePreamble(raw: string): boolean {
  return HARNESS_PREAMBLE_RE.test(raw.trim());
}
