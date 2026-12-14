# Project layouts (#264)

The work layout tab displays two actual read-only surfaces: tasks, Markdown
documents, project-linked Agent session transcripts, or workspace diffs. Existing
task/session open actions retain the existing editor, draft and command ownership.
No second editable Agent, terminal or Markdown engine is created.

Layout preferences are versioned and scoped by user/project. They contain only
task/tracker, document path, run ID or workspace ID locators, pane focus and ratio.
They contain no conversation body, commands, document content or replay state.
Current project data, tracker, hosts and workspace membership are checked before
rendering or fetching restored references. Missing references retain a closable
placeholder. Changing user/project clears component content immediately.

The separator accepts pointer dragging and arrow keys; Home/Enter resets the
ratio, which is clamped to 25–75%. A ResizeObserver degrades narrow containers to
one focused pane. Both panes remain mounted while focus changes, preventing
viewport changes or a disconnected external display from destroying state.
Closing a layout pane closes only a read-only reference. Existing task editor
draft guards, beforeunload protection and recovery storage remain authoritative;
opening a detail never moves that editor into the layout or unmounts it.

Browser fixtures cover task/session and Markdown/diff pairs, bilingual desktop
and narrow screenshots, restore, ratio, user isolation, access removal, closeable
invalid references, resize degradation and zero writes. They also open the
existing task editor, verify its dirty-close prompt and recover its draft after
refresh. Screenshots are generated in `.artifacts/pm-layout/`. These checks do not
represent native installation or real external-display acceptance.
