/** Pure Markdown edits for Composer: list continuation/renumbering, fence close, Tab indent, inline format. */
export interface MarkdownEditState { text: string; selectionStart: number; selectionEnd: number; }
export interface MarkdownEditResult { text: string; selectionStart: number; selectionEnd: number; }
export type InlineMarkdownWrapper = '**' | '*' | '`';

const ORDERED_ITEM_RE = /^([ \t]*)(\d+)\.([ \t]+)(.*)$/;
const ORDERED_EMPTY_RE = /^([ \t]*)(\d+)\.([ \t]+)$/;
const UNORDERED_ITEM_RE = /^([ \t]*)([-*+])([ \t]+)(.*)$/;
const UNORDERED_EMPTY_RE = /^([ \t]*)([-*+])([ \t]+)$/;
const FENCE_LINE_RE = /^([ \t]*)```/;
const BARE_FENCE_RE = /^([ \t]*)```$/;

function clampOffset(offset: number, length: number): number {
  return Math.max(0, Math.min(length, Math.trunc(offset)));
}

function lineStartAt(text: string, pos: number): number {
  if (pos <= 0) return 0;
  const idx = text.lastIndexOf('\n', pos - 1);
  return idx === -1 ? 0 : idx + 1;
}

function lineEndAt(text: string, pos: number): number {
  const idx = text.indexOf('\n', pos);
  return idx === -1 ? text.length : idx;
}

function countPriorFences(textBeforeLine: string): number {
  if (!textBeforeLine) return 0;
  let count = 0;
  for (const line of textBeforeLine.split('\n')) {
    if (FENCE_LINE_RE.test(line)) count += 1;
  }
  return count;
}

function renumberContiguousOrderedItems(
  tailText: string,
  targetIndent: string,
  startNextNumber: number,
): string {
  if (!tailText) return tailText;
  const lines = tailText.split('\n');
  let expected = startNextNumber;
  let changed = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim()) break;
    const match = line.match(ORDERED_ITEM_RE);
    if (match) {
      const [, indent = '', , sep = ' ', body = ''] = match;
      if (indent === targetIndent) { lines[i] = `${indent}${expected}.${sep}${body}`; expected += 1; changed = true; continue; }
      if (indent.length > targetIndent.length) continue;
      break;
    }
    const bulletMatch = line.match(UNORDERED_ITEM_RE);
    if (bulletMatch && (bulletMatch[1]?.length ?? 0) > targetIndent.length) continue;
    if (/^[ \t]+/.test(line) && line.search(/\S/) > targetIndent.length) continue;
    break;
  }
  return changed ? lines.join('\n') : tailText;
}

export function applyTabIndent(state: MarkdownEditState, shiftKey: boolean): MarkdownEditResult {
  const { text } = state;
  const start = clampOffset(state.selectionStart, text.length);
  const end = clampOffset(Math.max(start, state.selectionEnd), text.length);
  const blockStart = lineStartAt(text, start);
  const endAnchor = end > start && text[end - 1] === '\n' ? end - 1 : end;
  const blockEnd = lineEndAt(text, endAnchor);
  const lines = text.slice(blockStart, blockEnd).split('\n');

  if (!shiftKey) {
    const nextText = text.slice(0, blockStart) + lines.map((line) => `  ${line}`).join('\n') + text.slice(blockEnd);
    return { text: nextText, selectionStart: start + 2, selectionEnd: end + lines.length * 2 };
  }

  let runningStart = blockStart;
  let removedBeforeStart = 0;
  let removedBeforeEnd = 0;
  let startDone = false;
  let endDone = false;

  const outdented = lines.map((line) => {
    const lineStart = runningStart;
    const lineEnd = lineStart + line.length;
    runningStart = lineEnd + 1;
    const rm = line.startsWith('  ') ? 2 : line.startsWith(' ') || line.startsWith('\t') ? 1 : 0;

    if (!startDone && start <= lineEnd) {
      removedBeforeStart += Math.min(start - lineStart, rm);
      startDone = true;
    } else if (!startDone) {
      removedBeforeStart += rm;
    }

    if (!endDone && endAnchor <= lineEnd) {
      removedBeforeEnd += Math.min(Math.max(0, end - lineStart), rm);
      endDone = true;
    } else if (!endDone) {
      removedBeforeEnd += rm;
    }

    return line.slice(rm);
  });

  return {
    text: text.slice(0, blockStart) + outdented.join('\n') + text.slice(blockEnd),
    selectionStart: Math.max(blockStart, start - removedBeforeStart),
    selectionEnd: Math.max(blockStart, end - removedBeforeEnd),
  };
}

export function applyMarkdownNewline(state: MarkdownEditState): MarkdownEditResult | null {
  const { text } = state;
  const start = clampOffset(state.selectionStart, text.length);
  const end = clampOffset(Math.max(start, state.selectionEnd), text.length);
  const lStart = lineStartAt(text, start);
  const lEnd = lineEndAt(text, end);
  const beforeCaret = text.slice(lStart, start);
  const afterCaret = text.slice(end, lEnd);

  const bareFence = beforeCaret.match(BARE_FENCE_RE);
  if (bareFence && afterCaret.trim() === '' && countPriorFences(text.slice(0, lStart)) % 2 === 0) {
    const indent = bareFence[1] ?? '';
    const caretPos = start + 1 + indent.length;
    return {
      text: `${text.slice(0, start)}\n${indent}\n${indent}\`\`\`${text.slice(lEnd)}`,
      selectionStart: caretPos,
      selectionEnd: caretPos,
    };
  }

  if ((ORDERED_EMPTY_RE.test(beforeCaret) || UNORDERED_EMPTY_RE.test(beforeCaret)) && afterCaret.trim() === '') {
    return { text: text.slice(0, lStart) + text.slice(lEnd), selectionStart: lStart, selectionEnd: lStart };
  }

  const orderedMatch = beforeCaret.match(ORDERED_ITEM_RE);
  if (orderedMatch) {
    const indent = orderedMatch[1] ?? '';
    const currentNum = Number.parseInt(orderedMatch[2] ?? '1', 10);
    if ((orderedMatch[4] ?? '').length > 0 || afterCaret.trim().length > 0) {
      const nextNum = Number.isFinite(currentNum) ? currentNum + 1 : 2;
      const prefix = `\n${indent}${nextNum}. `;
      const restStartIdx = text.indexOf('\n', lEnd);
      const afterLine = restStartIdx === -1 ? '' : text.slice(restStartIdx + 1);
      const renumbered = renumberContiguousOrderedItems(afterLine, indent, nextNum + 1);
      const tail = text.slice(end, lEnd) + (restStartIdx === -1 ? '' : `\n${renumbered}`);
      const caretPos = start + prefix.length;
      return { text: text.slice(0, start) + prefix + tail, selectionStart: caretPos, selectionEnd: caretPos };
    }
  }

  const bulletMatch = beforeCaret.match(UNORDERED_ITEM_RE);
  if (bulletMatch) {
    const indent = bulletMatch[1] ?? '';
    const marker = bulletMatch[2] ?? '-';
    if ((bulletMatch[4] ?? '').length > 0 || afterCaret.trim().length > 0) {
      const prefix = `\n${indent}${marker} `;
      const caretPos = start + prefix.length;
      return { text: text.slice(0, start) + prefix + text.slice(end), selectionStart: caretPos, selectionEnd: caretPos };
    }
  }

  return null;
}

export function applyInlineFormat(
  state: MarkdownEditState,
  wrapper: InlineMarkdownWrapper,
): MarkdownEditResult {
  const { text } = state;
  const start = clampOffset(state.selectionStart, text.length);
  const end = clampOffset(Math.max(start, state.selectionEnd), text.length);
  const wLen = wrapper.length;

  if (start === end) {
    const caret = start + wLen;
    return { text: `${text.slice(0, start)}${wrapper}${wrapper}${text.slice(end)}`, selectionStart: caret, selectionEnd: caret };
  }

  const beforeMatches = start >= wLen && text.slice(start - wLen, start) === wrapper;
  const afterMatches = end + wLen <= text.length && text.slice(end, end + wLen) === wrapper;
  const boldMaskingItalic =
    wrapper === '*' &&
    ((start >= 2 && text.slice(start - 2, start) === '**') ||
      (end + 2 <= text.length && text.slice(end, end + 2) === '**'));

  if (beforeMatches && afterMatches && !boldMaskingItalic) {
    return {
      text: text.slice(0, start - wLen) + text.slice(start, end) + text.slice(end + wLen),
      selectionStart: start - wLen,
      selectionEnd: end - wLen,
    };
  }

  return {
    text: `${text.slice(0, start)}${wrapper}${text.slice(start, end)}${wrapper}${text.slice(end)}`,
    selectionStart: start + wLen,
    selectionEnd: end + wLen,
  };
}

export function applyCodeBlockFormat(state: MarkdownEditState): MarkdownEditResult {
  const { text } = state;
  const start = clampOffset(state.selectionStart, text.length);
  const end = clampOffset(Math.max(start, state.selectionEnd), text.length);
  const lStart = lineStartAt(text, start);
  const lEnd = lineEndAt(text, end);
  const leadNl = start > lStart && text.slice(lStart, start).trim().length > 0 ? '\n' : '';
  const trailNl = end < lEnd && text.slice(end, lEnd).trim().length > 0 ? '\n' : '';
  const prefix = `${leadNl}\`\`\`\n`;
  const suffix = `\n\`\`\`${trailNl}`;
  const selected = text.slice(start, end);

  if (!selected) {
    const caret = start + prefix.length;
    return { text: `${text.slice(0, start)}${prefix}${suffix}${text.slice(end)}`, selectionStart: caret, selectionEnd: caret };
  }

  const body = selected.endsWith('\n') ? selected.slice(0, -1) : selected;
  const innerStart = start + prefix.length;
  return {
    text: `${text.slice(0, start)}${prefix}${body}${suffix}${text.slice(end)}`,
    selectionStart: innerStart,
    selectionEnd: innerStart + body.length,
  };
}

/** Auto-indent column-0 list markers (`1. `, `- `, `* `, `+ `) by 2 spaces outside code fences. */
export function applyMarkdownListAutoIndent(
  prevText: string,
  nextText: string,
  selectionStart: number,
): MarkdownEditResult | null {
  if (nextText.length !== prevText.length + 1) return null;
  const caret = clampOffset(selectionStart, nextText.length);
  if (caret <= 0 || nextText[caret - 1] !== ' ') return null;
  const lStart = lineStartAt(nextText, caret);
  if (countPriorFences(lStart > 0 ? nextText.slice(0, lStart - 1) : '') % 2 === 1) return null;
  if (!/^(?:\d+\.|[-*+]) $/.test(nextText.slice(lStart, caret))) return null;
  return { text: `${nextText.slice(0, lStart)}  ${nextText.slice(lStart)}`, selectionStart: caret + 2, selectionEnd: caret + 2 };
}
