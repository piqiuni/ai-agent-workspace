# OKR measurement and evidence

Refs #257. The server reads only Markdown beneath the project's configured
`documentPaths.okr` directory. Opening an old project does not create config,
directories, objectives, measurements, or templates.

## Document grammar

A cycle is declared by `# 2027 Q1 OKR` or `cycle: 2027-Q1`, outside code
fences. Otherwise the Markdown filename supplies the cycle, supporting the
existing `EXAMPLE.md` skeleton. Conflicting declarations are diagnosed.
Objectives use `## O-ID Title` or `## OBJ-ID Title`; KRs use
`### KR-ID Title` or `- KR-ID Title`. Indented list fields support `kind`,
`baseline`, `target`, `current`, `unit`, `currentUnit`, and `source`.
`kind` accepts count, percent, decreasing, boolean, milestone, or manual.
Fields require Markdown list markers; plain prose is never treated as a field.
Any new section heading ends the previous KR field scope.
Milestone and manual values are explicit numeric measurements. No formulas run.

Progress is `(current - baseline) / (target - baseline)`. Raw ratio and original
values remain available; only display percentage is clamped to 0 through 100.
Decreasing metrics require a lower target. Boolean metrics use false=0, true=1.
Missing/null current is unmeasured with a diagnostic. Malformed values, zero
denominators and incompatible units are invalid. Linked task completion never
supplies a measurement. Canonical task references retain their project identity.

## Append-only history

Each explicit measurement is a JSON line in a `sovrel-okr-evidence` code fence.
Required fields are projectId, cycle, krId, eventId, timestamp, source, action.
Measurement and correction events also require value. Corrections and revoke
events require supersedes identifying an active event in the same composite
identity. Revoke events contain no value. Optional unit and note are bounded.
Unknown fields and oversized events are rejected.

File order controls correction application; timestamps describe provenance and
never reorder history. Corrections and revocations append records without
changing old records. A revocation falls back to the latest remaining active
measurement, or unmeasured when none remain. Duplicate identical events have
one effect; reuse with different content conflicts.

## Server interface

`getProjectOkr(userId, projectId)` returns documents and diagnostics.
`appendProjectOkrEvidence(userId, projectId, {path, expectedDigest, event})`
returns the parsed document and appended flag. These are module-local services;
this change does not introduce a route or shared UI contract.

Writes require a verified local Markdown project, configured OKR path, exactly
one matching project/cycle/KR across the project, and the current document
digest. Traversal and symbolic links are rejected. Original Markdown is
preserved as an exact prefix and new events use its newline convention.
Digest conflicts leave the document unchanged. Identical retries with the
current digest do not write. SQLite is not an OKR content authority.
Incomplete scans and document diagnostics remain visible on reads and refuse
evidence writes because identity uniqueness cannot be established safely.
Candidate evidence is parsed before replacement; incompatible measurement
types or units leave both file bytes and modification time unchanged. Existing
invalid hand-edited data must be corrected in its source document first.

The synchronous digest check immediately precedes atomic replacement, matching
the existing local document edit approach. It is not a filesystem transaction
against unrelated external writers; callers must refresh on revision conflict.
