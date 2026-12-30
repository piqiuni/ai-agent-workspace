export interface ParsedHandoffMessage {
  isHandoff: boolean;
  userText: string;
  metaSummary: string | null;
}

const HANDOFF_HEADER_PREFIX = '[Cross-Agent Handoff Context]';
const NEXT_TURN_MARKER_RE = /^###\s+Next Turn Instruction\s*$/im;

/**
 * Splits a `[Cross-Agent Handoff Context]` envelope out of a user message so
 * transcripts, copy/edit actions, and titles display only the real instruction.
 */
export function parseHandoffUserMessage(rawText: string | null | undefined): ParsedHandoffMessage {
  const text = rawText ?? '';
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(HANDOFF_HEADER_PREFIX)) {
    return { isHandoff: false, userText: text, metaSummary: null };
  }
  const match = NEXT_TURN_MARKER_RE.exec(trimmed);
  if (!match) {
    return { isHandoff: true, userText: '', metaSummary: trimmed.slice(0, 240) };
  }
  const headerPart = trimmed.slice(0, match.index).trim();
  const instructionPart = trimmed.slice(match.index + match[0].length).replace(/^\r?\n/, '').trim();
  const sourceMatch = headerPart.match(/^-\s*Source Agent:\s*(.+)$/im);
  const metaSummary = sourceMatch?.[1]?.trim() ?? null;
  return {
    isHandoff: true,
    userText: instructionPart,
    metaSummary,
  };
}
