const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';

export interface TerminalDraftHandoff {
  id: string;
  text: string;
}

/**
 * Terminal applications treat bracketed paste as one paste operation. Newlines
 * inside the payload therefore stay in the draft instead of submitting each
 * line as if the user pressed Enter. The frame carries the exact draft text.
 */
export function terminalPasteFrame(text: string): string {
  return `${BRACKETED_PASTE_START}${text}${BRACKETED_PASTE_END}`;
}
