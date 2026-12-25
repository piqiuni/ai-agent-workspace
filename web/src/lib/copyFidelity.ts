/**
 * Copy-fidelity helpers ensuring copied prompts, quotes, and code blocks
 * preserve the exact original Markdown / source text without lossy DOM artifacts.
 */

export interface StripQuoteOptions {
  /** Strip all nested `>` levels (default false strips one blockquote level per line). */
  allLevels?: boolean;
}

/**
 * Strips Markdown blockquote `>` prefixes cleanly while normalizing CRLF and
 * preserving indentation inside the quoted body (including quoted code blocks).
 */
export function stripMarkdownQuotePrefixes(
  text: string,
  options: StripQuoteOptions = {},
): string {
  const normalized = text.replace(/\r\n?/g, '\n');
  const pattern = options.allLevels ? /^(?:[ \t]*>[ \t]?)+/ : /^[ \t]*>[ \t]?/;
  return normalized
    .split('\n')
    .map((line) => line.replace(pattern, ''))
    .join('\n');
}

/**
 * Returns exact un-mutated source text for a fenced Markdown code block without
 * syntax highlighting tokens, line numbers, or trailing UI labels.
 */
export function extractExactCodeBlockSource(lines: readonly string[]): string {
  return lines.join('\n');
}

/**
 * Returns exact original prompt Markdown/source text for prompt-pill and
 * TurnNavRail outline copy actions.
 */
export function extractExactPromptSource(raw: string): string {
  return raw.replace(/\r\n?/g, '\n');
}

/**
 * Prepares a clipboard payload from a quoted selection or blockquote element.
 * When the input contains Markdown blockquote markers, strips `>` prefixes;
 * otherwise returns the exact source text untouched.
 */
export function prepareQuotedCopyText(
  raw: string,
  options: StripQuoteOptions = {},
): string {
  const normalized = raw.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const hasQuoteLine = lines.some((line) => /^[ \t]*>/.test(line));
  return hasQuoteLine ? stripMarkdownQuotePrefixes(normalized, options) : normalized;
}
