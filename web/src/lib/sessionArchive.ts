import type { ConversationArchiveAncestor, SessionSummary } from './api';

/**
 * Ancestors that currently keep this session archived. Archive is Hub
 * metadata, so this is available even when the Host is offline; it never
 * implies the native CLI history was modified.
 */
export function archiveAncestors(session: SessionSummary): ConversationArchiveAncestor[] {
  return session.archivedBy ?? [];
}

/** A stored archive link exists but its ancestor identity is unreadable. */
export function archiveOriginUnresolved(session: SessionSummary): boolean {
  return session.archivedByUnresolved === true;
}

/**
 * Why an unarchive request cannot succeed on its own. Returns `null` when the
 * session is free to restore, or when it is not currently archived.
 */
export function unarchiveBlockedReason(session: SessionSummary): string | null {
  if (!session.archived) return null;
  if (archiveOriginUnresolved(session)) {
    return 'This session is archived through a source that could not be identified. Restore the originating session before trying again.';
  }
  if (archiveAncestors(session).length === 0) return null;
  return 'This session is archived with an ancestor session. Restore that ancestor to bring it back.';
}

/**
 * The rail has two mutually exclusive views: Active lists unarchived rows and
 * Archived lists archived rows. A successful toggle must move the row between
 * them, otherwise a restored row keeps looking archived in the Archived view.
 */
export function sessionFitsArchiveView(
  session: SessionSummary,
  archivedView: boolean,
): boolean {
  return (session.archived === true) === archivedView;
}


/** Short rail label for a ready fork, or `null` when there is no usable origin. */
export function forkOriginLabel(session: SessionSummary): string | null {
  const origin = session.forkOrigin;
  if (!origin || origin.state !== 'ready') return null;
  const title = origin.sourceTitle?.trim();
  return title ? `Fork of ${title}` : 'Forked session';
}
