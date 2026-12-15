# Read-only task time views (#265)

The unified task surface adds timeline, calendar and dependency modes. All six
modes consume the same authorized task dataset and active filter. Selecting a task
uses its canonical project/tracker identity to open the existing detail surface.

Time zones are user/project view preferences in local storage, defaulting to UTC.
They do not alter project.yaml or tracker fields. Date-only values remain calendar
dates; explicit-offset timestamps are converted in the row's project view zone.
Overdue filters use that same zone for date-only deadlines and the actual instant
for timestamps. Ambiguous timestamps without an offset are not scheduled.

Week windows contain seven days and month windows contain 42 days, starting Monday.
Timeline rows overlap the visible window. Calendar entries occur once, on the first
visible day of their interval; continuing tasks are not duplicated across cells.
Tasks without a usable start or due date remain in the unplanned section. Each
task list has a bounded virtual window with keyboard navigation and detail links.

Dependency analysis resolves native references only in the same project/tracker.
Canonical references require an exact accessible match; missing, filtered or
inaccessible references remain unresolved, without fetching another dataset.
Iterative strongly connected components detect exact cycles; unfinished tasks
inherit blockers through dependencies. Done/cancelled dependencies stop blocker
propagation. Indentation is capped at eight levels, including long chains.

These views do not edit dates, dispatch Agents, reschedule dependencies, change
acceptance, or write tracker content. Access revocation immediately removes rows
and project preferences from the rendered surface.

Validation includes DST/month-end semantics, 30,000-node chains, scoped unresolved
references, saved-view compatibility and real browser fixtures in English/Chinese
at 390px/1280px. Browser fixtures are not real mobile or desktop installation
acceptance. Screenshots are generated under `.artifacts/pm-time/`.
