export interface BuiltinPmSkillDefinition {
  id: "sovrel-pm-plan" | "sovrel-pm-triage" | "sovrel-pm-deliver";
  name: string;
  description: string;
  content: string;
}

const AGENT_PROPOSAL_CONTRACT = `
## Native project proposal contract
Read GET /api/projects/:projectId/pm/agent/query for goals, dependencies, file conflicts,
and human acceptance context. Query and preview confer no execution authority.
Use POST /api/projects/:projectId/pm/agent/preview with JSON:
{"provider":"codex","intent":"breakdown","actions":[{"kind":"create","input":{"title":"Example","dod":["Independent verification"]}}]}
Use the actual provider id (codex, claude-code, or agy). Intents: goals, dependencies,
breakdown, schedule, acceptance, retrospective, document.
Allowed actions: create inbox task; update startDate/dueDate/estimateMinutes/priority;
prepare-work with task ref and primary/worktree mode; document-proposal with configured
Markdown path and after text. A document proposal never writes its body.
Present the project, host, action diff, conflicts, and expiry to the human.
Only the human may confirm the exact preview id/digest using the native confirmation UI.
Never call confirmation autonomously, mark acceptance, send a first provider message,
or treat prepared work / completed Run as task completion. Changed or expired previews
require fresh review. Unknown dispatch results must never be replayed.
`;

export const BUILTIN_PM_SKILLS: readonly BuiltinPmSkillDefinition[] = [
  {
    id: "sovrel-pm-plan",
    name: "sovrel-pm-plan",
    description:
      "Guide scope breakdown in intake chats and emit structured sovrel-issue-draft blocks with goals, ownerFiles, and DoD.",
    content: `---
name: sovrel-pm-plan
description: Guide scope breakdown in intake chats and emit structured sovrel-issue-draft blocks with goals, ownerFiles, and DoD.
---

# sovrel-pm-plan

Use this skill during issue intake and sprint planning conversations inside Sovrel.

## Workflow
1. Clarify the objective, explicit non-goals, target milestone/phase, and priority (\`p0\`–\`p3\`).
2. Identify concrete \`ownerFiles\` path prefixes or globs so parallel worktrees can avoid merge collisions.
3. Write objective Definition of Done (DoD) checkboxes that can be verified independently.
4. Emit a structured fenced block in the format below so Sovrel can extract and preview it cleanly:

\`\`\`sovrel-issue-draft
title: Short imperative issue title
type: feature
phase: M5.1
priority: p1
ownerFiles:
  - server/src/example/**
dependsOn: []
dod:
  - Unit tests cover core edge cases
  - Typecheck and lint checks pass
---
## Goal
Concise statement of why this work item exists and what stays out of scope.
\`\`\`
`,
  },
  {
    id: "sovrel-pm-triage",
    name: "sovrel-pm-triage",
    description:
      "Split follow-up bugs or tech debt uncovered mid-task into clean, isolated sovrel-issue-draft items without expanding active PR scope.",
    content: `---
name: sovrel-pm-triage
description: Split follow-up bugs or tech debt uncovered mid-task into clean, isolated sovrel-issue-draft items without expanding active PR scope.
---

# sovrel-pm-triage

Use this skill when unrelated bugs, refactors, or follow-ups appear during active feature work.

## Rules
- Never silently expand the active branch/PR beyond its approved ownerFiles.
- Capture minimal reproduction notes, affected files, and verification steps in a standalone draft block:

\`\`\`sovrel-issue-draft
title: Follow-up bug or tech debt summary
type: bug
phase: Backlog
priority: p2
ownerFiles:
  - web/src/example.tsx
dependsOn: []
dod:
  - Root cause fix verified with regression test
---
## Context
Describe the symptom observed and why it is deferred from the current active task.
\`\`\`
`,
  },
  {
    id: "sovrel-pm-deliver",
    name: "sovrel-pm-deliver",
    description:
      "Verify Definition of Done gates before handoff and produce an objective Sovrel delivery receipt for writeback.",
    content: `---
name: sovrel-pm-deliver
description: Verify Definition of Done gates before handoff and produce an objective Sovrel delivery receipt for writeback.
---

# sovrel-pm-deliver

Use this skill when completing an issue inside a primary workspace or isolated git worktree.

## Checklist
1. Walk each DoD item and run the concrete verification command (\`typecheck\`, \`check:lines\`, targeted tests).
2. Summarize modified files and exact observed test counts without extrapolation.
3. Emit a structured receipt snippet suitable for WorkItem writeback:

\`\`\`sovrel-delivery-receipt
status: review
checks:
  - npm run typecheck (pass)
  - npx tsx --test ... (pass)
summary: Short verified summary of changes ready for human review.
\`\`\`
`,
  },
];

export function listBuiltinPmSkills(): readonly BuiltinPmSkillDefinition[] {
  return BUILTIN_PM_SKILLS.map(skill => ({ ...skill, content: skill.content + AGENT_PROPOSAL_CONTRACT }));
}

export function getBuiltinPmSkill(id: string): BuiltinPmSkillDefinition | undefined {
  return listBuiltinPmSkills().find((skill) => skill.id === id);
}
