import { PLUGIN_SCHEMA_V2 } from "./schema.js";

/**
 * ADR 0027 §3 & Issue #106: Static zero-network `sovrel-plugin-v2` starter manifests.
 * Split from `starterCatalog.ts` to keep each source module compact and easy to audit.
 */

const INCIDENT_RUNBOOK_MANIFEST: Record<string, unknown> = {
  schemaVersion: PLUGIN_SCHEMA_V2,
  id: "incident-runbook",
  version: "1.0.0",
  displayName: "Incident Runbook",
  description:
    "On-call incident triage guidance, curated HTTPS status links, and quick jump to node diagnostics.",
  entrySlot: "extensions",
  capabilities: ["readonly-panel", "links-group", "quick-action"],
  panelSummary:
    "Before mitigating an incident: 1) confirm affected hosts and recent deploys, 2) capture failing logs or metrics, 3) verify rollback or hotfix scope with a human reviewer before applying changes.",
  quickAction: "open-nodes",
  quickActionLabel: "Inspect Hosts & Nodes",
  links: [
    {
      label: "Service Status Dashboard",
      url: "https://status.example.com",
      description: "Live uptime and active incident announcements",
    },
    {
      label: "On-Call Runbook Portal",
      url: "https://runbooks.example.com/incidents",
      description: "Standard escalation playbooks and rollback steps",
    },
    {
      label: "Telemetry & Error Explorer",
      url: "https://metrics.example.com/overview",
      description: "Read-only latency, saturation, and error rate charts",
    },
  ],
};

const PR_REVIEW_PROMPTS_MANIFEST: Record<string, unknown> = {
  schemaVersion: PLUGIN_SCHEMA_V2,
  id: "pr-review-prompts",
  version: "1.0.0",
  displayName: "PR Review Prompts",
  description:
    "Curated code review, security boundary audit, and regression checklist prompt templates for Composer drafts.",
  entrySlot: "extensions",
  capabilities: ["prompt-templates"],
  promptTemplates: [
    {
      id: "diff-correctness-review",
      title: "Diff Correctness & Edge-Case Audit",
      description:
        "Review staged or branch changes for bugs, race conditions, and missing edge cases without editing code.",
      category: "review",
      targetProvider: "any",
      prompt:
        "Review the current git diff in read-only mode:\n1. Identify concrete correctness bugs, unhandled error paths, or concurrency races.\n2. Flag contract mismatches between API payloads and callers.\n3. Cite exact file paths and line numbers, ordered by severity.",
    },
    {
      id: "security-boundary-check",
      title: "Security & Auth Boundary Review",
      description:
        "Inspect route auth, CSRF checks, path-fencing, symlink safety, and secret redaction.",
      category: "security",
      targetProvider: "codex",
      prompt:
        "Audit all changed files for security regressions:\n- Verify authentication and CSRF enforcement on mutating endpoints.\n- Check filesystem operations for path traversal, symlink escape, and size limits.\n- Confirm logs and error payloads never expose local absolute paths or credentials.",
    },
    {
      id: "regression-test-gap-check",
      title: "Regression Test Gap Analysis",
      description:
        "Identify untested branches and propose minimal high-signal unit tests.",
      category: "testing",
      targetProvider: "claude",
      prompt:
        "Inspect the modified modules and their accompanying test suites:\n1. List boundary conditions and failure modes lacking test coverage.\n2. Propose focused deterministic unit tests without introducing flaky timers or network calls.",
    },
  ],
};

const RELEASE_CHECKLIST_MANIFEST: Record<string, unknown> = {
  schemaVersion: PLUGIN_SCHEMA_V2,
  id: "release-checklist",
  version: "1.0.0",
  displayName: "Release Checklist",
  description:
    "Pre-release verification workflow presets, approval/delegation status cards, and quick navigation to Orchestrate.",
  entrySlot: "extensions",
  capabilities: ["workflow-presets", "status-widgets", "quick-action"],
  quickAction: "open-orchestrate",
  quickActionLabel: "Open Orchestrate",
  workflowPresets: [
    {
      id: "pre-release-verify",
      title: "Pre-Release Full Gate Verification",
      description:
        "Prefill a read-only verification delegation to run typecheck, tests, line-limit, and i18n checks.",
      role: "release-verifier",
      instructions:
        "In an isolated workspace, run the full release verification gate and summarize pass/fail evidence with command outputs. Do not modify files, commit, push, or tag.",
      suggestedChecks: [
        "npm run typecheck",
        "npm test",
        "npm run check:lines",
        "npm run check:i18n",
      ],
    },
    {
      id: "release-notes-audit",
      title: "Release Scope & Breaking-Change Audit",
      description:
        "Prefill a delegation to cross-check recent commits against docs and ADR contracts.",
      role: "release-auditor",
      instructions:
        "Compare recent commits since the previous release tag against ADRs and user-facing docs. Highlight breaking changes, schema updates, and migration notes for human release approval.",
      suggestedChecks: ["git log --oneline -n 20", "npm run build"],
    },
  ],
  statusWidgets: [
    {
      id: "release-pending-approvals",
      title: "Pending Approvals",
      source: "pending-approvals",
      subtitle: "Confirm open approvals before cutting a release",
    },
    {
      id: "release-recent-delegations",
      title: "Recent Delegations",
      source: "recent-delegations",
      subtitle: "Latest verification and worker execution outcomes",
    },
  ],
};

const SWARM_OPS_HUD_MANIFEST: Record<string, unknown> = {
  schemaVersion: PLUGIN_SCHEMA_V2,
  id: "swarm-ops-hud",
  version: "1.0.0",
  displayName: "Swarm Ops HUD",
  description:
    "Read-only collaboration channel status cards for Swarm activity and host fleet health with quick worker access.",
  entrySlot: "collab",
  capabilities: ["status-widgets", "quick-action", "readonly-panel"],
  panelSummary:
    "Read-only operational overview for human-led coordination. Inspect Swarm member activity and host health here before dispatching or reviewing worker changes.",
  quickAction: "open-workers",
  quickActionLabel: "Open Worker Queue",
  statusWidgets: [
    {
      id: "collab-swarm-summary",
      title: "Swarm Activity Summary",
      source: "swarm-summary",
      subtitle: "Active members, waiting peers, and plan progress",
    },
    {
      id: "collab-host-health",
      title: "Host Fleet Health",
      source: "host-health",
      subtitle: "Online host count and read-only telemetry status",
    },
  ],
};

const SUPERPOWERS_TDD_MANIFEST: Record<string, unknown> = {
  schemaVersion: PLUGIN_SCHEMA_V2,
  id: "superpowers-tdd",
  version: "1.0.0",
  displayName: "Superpowers TDD",
  description:
    "Disciplined TDD red-green-refactor, systematic root-cause debugging, and architecture brainstorming templates.",
  entrySlot: "extensions",
  capabilities: ["prompt-templates", "workflow-presets", "readonly-panel"],
  panelSummary:
    "Discipline-first engineering loop: write a failing deterministic test (RED), implement the minimal fix (GREEN), refactor cleanly with passing gates (REFACTOR), and confirm root cause before patching.",
  promptTemplates: [
    {
      id: "tdd-red-green-refactor",
      title: "TDD Red-Green-Refactor Loop",
      description:
        "Enforce writing a minimal failing test before implementation, then refactoring only on green.",
      category: "tdd",
      targetProvider: "any",
      prompt:
        "Follow strict Red-Green-Refactor for this change:\n1. RED: Add the smallest deterministic test that reproduces the missing behavior and confirm it fails for the expected reason.\n2. GREEN: Write the minimum production code needed to make the test pass.\n3. REFACTOR: Simplify duplication and verify the entire test suite and typecheck remain green.",
    },
    {
      id: "systematic-root-cause-debug",
      title: "Systematic Root-Cause Debugging",
      description:
        "Trace failure evidence before proposing fixes — no shotgun edits or blind retries.",
      category: "debugging",
      targetProvider: "any",
      prompt:
        "Diagnose this bug systematically without guessing:\n1. Reproduce and capture the exact failing input, state, and stack trace.\n2. Trace data flow backward from the symptom to the true origin.\n3. State one falsifiable hypothesis, verify it with evidence, and propose the smallest root-cause fix plus a regression test.",
    },
    {
      id: "architecture-brainstorm",
      title: "Architecture Design Brainstorm",
      description:
        "Compare 2-3 concrete designs with trade-offs, invariants, and rollback boundaries before coding.",
      category: "architecture",
      targetProvider: "claude",
      prompt:
        "Before writing code, brainstorm 2-3 concrete architectural options for this requirement:\n- Summarize boundaries, data contracts, failure modes, and testability for each option.\n- Recommend the simplest maintainable option that respects existing module limits.\n- List explicit non-goals and open risks.",
    },
  ],
  workflowPresets: [
    {
      id: "tdd-verification-pass",
      title: "TDD Red-Green Verification Gate",
      description:
        "Prefill a focused engineering delegation requiring failing-first test evidence and clean refactor.",
      role: "tdd-engineer",
      instructions:
        "Implement the requested change using strict TDD. Report the initial failing assertion, the minimal passing implementation, and final verification output.",
      suggestedChecks: ["npm run typecheck", "npm test"],
    },
  ],
};

const PAIR_CODING_PRESETS_MANIFEST: Record<string, unknown> = {
  schemaVersion: PLUGIN_SCHEMA_V2,
  id: "pair-coding-presets",
  version: "1.0.0",
  displayName: "Pair Coding Presets",
  description:
    "Curated Pair Coder, Principal Architect, and Security Reviewer persona prompts and delegation role presets.",
  entrySlot: "extensions",
  capabilities: ["prompt-templates", "workflow-presets"],
  promptTemplates: [
    {
      id: "role-pair-coder",
      title: "Pair Coder Mode",
      description:
        "Collaborate step-by-step with crisp trade-offs, small diffs, and explicit verification checkpoints.",
      category: "persona",
      targetProvider: "any",
      prompt:
        "Act as a pragmatic Pair Coder:\n- Propose the smallest safe slice first and explain why.\n- Keep diffs focused, preserve existing conventions, and avoid speculative rewrites.\n- After each slice, summarize what changed and the exact command to verify it.",
    },
    {
      id: "role-principal-architect",
      title: "Principal Architect Review",
      description:
        "Evaluate coupling, contract stability, scalability, and long-term maintenance cost.",
      category: "persona",
      targetProvider: "claude",
      prompt:
        "Review this design as a Principal Architect:\n1. Check module boundaries, ownership clarity, and dependency direction.\n2. Identify brittle contracts, hidden state coupling, or scaling bottlenecks.\n3. Recommend concrete simplifications with minimal blast radius.",
    },
    {
      id: "role-security-reviewer",
      title: "Security Reviewer Persona",
      description:
        "Perform adversarial threat modeling on inputs, auth, storage, and process execution boundaries.",
      category: "security",
      targetProvider: "codex",
      prompt:
        "Review this change as an adversarial Security Reviewer:\n- Trace untrusted input from boundary to sink.\n- Check authentication, authorization, CSRF, path confinement, and injection surfaces.\n- Report concrete exploit scenarios and fail-closed remediations.",
    },
  ],
  workflowPresets: [
    {
      id: "pair-coder-delegate",
      title: "Pair Coder Slice Delegation",
      description:
        "Delegate a bounded implementation slice with tight scope and automated test verification.",
      role: "pair-coder",
      instructions:
        "Deliver one cleanly scoped implementation slice following repository style rules. Include unit tests and report exact changed files.",
      suggestedChecks: ["npm run typecheck", "npm run check:lines", "npm test"],
    },
    {
      id: "architect-design-audit",
      title: "Architect Boundary Audit",
      description:
        "Read-only delegation to evaluate API contracts, file boundaries, and migration risks.",
      role: "architect",
      instructions:
        "Inspect the proposed module structure and contracts in read-only mode. Flag boundary violations, circular imports, and missing invariants.",
      suggestedChecks: ["npm run typecheck"],
    },
    {
      id: "security-reviewer-pass",
      title: "Security Reviewer Sign-Off",
      description:
        "Read-only security audit focused on auth, sandboxing, and secret hygiene.",
      role: "security-reviewer",
      instructions:
        "Audit all modified endpoints, filesystem calls, and client inputs for security regressions without altering source files.",
      suggestedChecks: ["npm test"],
    },
  ],
};

const THREE_FILE_PLANNING_MANIFEST: Record<string, unknown> = {
  schemaVersion: PLUGIN_SCHEMA_V2,
  id: "three-file-planning",
  version: "1.0.0",
  displayName: "Three-File Planning",
  description:
    "Context-reset-resilient planning workflow using task_plan, findings, and progress markdown artifacts.",
  entrySlot: "extensions",
  capabilities: ["prompt-templates", "workflow-presets", "readonly-panel"],
  panelSummary:
    "Keep long-horizon multi-step work resilient across context resets by maintaining three focused files: task_plan.md (goals & checklist), findings.md (facts & decisions), and progress.md (verified milestones).",
  promptTemplates: [
    {
      id: "init-task-plan",
      title: "Initialize task_plan.md",
      description:
        "Draft a structured goal, constraints, milestones, and verification checklist.",
      category: "planning",
      targetProvider: "any",
      prompt:
        "Draft a concise task_plan.md for the current objective:\n- Problem statement and explicit acceptance criteria\n- Strict file boundaries and non-goals\n- Ordered milestone checklist with concrete verification commands for each step.",
    },
    {
      id: "record-findings",
      title: "Capture findings.md Decisions",
      description:
        "Log verified code facts, API contracts, and root causes to avoid re-reading files after compaction.",
      category: "planning",
      targetProvider: "any",
      prompt:
        "Update findings.md with only verified facts from this investigation:\n- Key file locations, symbol contracts, and edge cases observed\n- Design decisions made and why alternatives were rejected\n- Open questions or risks that require confirmation.",
    },
    {
      id: "sync-progress-log",
      title: "Checkpoint progress.md Handoff",
      description:
        "Record completed steps, test evidence, and exact next action for seamless resume.",
      category: "planning",
      targetProvider: "any",
      prompt:
        "Write a crisp progress.md checkpoint:\n- Completed milestones with verification command results\n- Files modified and current branch state\n- Exact next step so a fresh session can resume immediately without rediscovery.",
    },
  ],
  workflowPresets: [
    {
      id: "three-file-long-task",
      title: "Three-File Resilient Execution Plan",
      description:
        "Prefill a multi-step delegation that maintains task_plan, findings, and progress checkpoints.",
      role: "planning-lead",
      instructions:
        "Maintain task_plan.md, findings.md, and progress.md throughout execution. Record verified facts before editing and summarize gate results at each checkpoint.",
      suggestedChecks: ["npm run typecheck", "npm test"],
    },
  ],
};

const SECURITY_AUDIT_PACK_MANIFEST: Record<string, unknown> = {
  schemaVersion: PLUGIN_SCHEMA_V2,
  id: "security-audit-pack",
  version: "1.0.0",
  displayName: "Security Audit Pack",
  description:
    "Code security audit prompts, PR vulnerability checks, pre-release redline checklists, and live usage/approval cards.",
  entrySlot: "extensions",
  capabilities: [
    "prompt-templates",
    "workflow-presets",
    "status-widgets",
    "quick-action",
  ],
  quickAction: "open-inbox",
  quickActionLabel: "Open Approval Inbox",
  promptTemplates: [
    {
      id: "code-security-audit",
      title: "Deep Code Security Audit",
      description:
        "Inspect input validation, command execution, file permissions, and secret redaction across modules.",
      category: "security",
      targetProvider: "any",
      prompt:
        "Perform a thorough security audit of the target module:\n1. Check command spawning, shell quoting, and argument injection risks.\n2. Verify path confinement, symlink rejection, and bounded payload sizes.\n3. Confirm credentials, headers, and local host paths are never leaked in errors or logs.",
    },
    {
      id: "pr-vulnerability-check",
      title: "PR Vulnerability Triage",
      description:
        "Scan pull request diffs for auth bypasses, XSS/CSP breaks, SSRF, and privilege escalation.",
      category: "security",
      targetProvider: "codex",
      prompt:
        "Scan the current PR diff for high-impact vulnerabilities:\n- Authentication, session cookie flags, and CSRF validation on mutating routes\n- Dangerous HTML/script injection, unsafe URL protocols, or CSP regressions\n- Rate limits, unbounded loops, and denial-of-service vectors.",
    },
    {
      id: "release-redline-checklist",
      title: "Pre-Release Redline Checklist",
      description:
        "Verify frozen identifiers, signing/hash gates, dependency hygiene, and zero debug backdoors.",
      category: "release",
      targetProvider: "any",
      prompt:
        "Run the pre-release security redline checklist:\n1. Confirm no hardcoded secrets, debug bypasses, or relaxed CSP rules exist.\n2. Verify frozen product identifiers and upgrade codes remain intact.\n3. Confirm every automated test, i18n check, and schema validator passes.",
    },
  ],
  workflowPresets: [
    {
      id: "security-redline-gate",
      title: "Pre-Release Security Redline Gate",
      description:
        "Prefill a read-only security verification delegation before tagging a release.",
      role: "security-auditor",
      instructions:
        "Execute a read-only security redline audit on the release branch. Verify CSRF/auth tests, plugin schema strictness, and zero secret leakage.",
      suggestedChecks: ["npm run typecheck", "npm test", "npm run check:i18n"],
    },
  ],
  statusWidgets: [
    {
      id: "security-usage-summary",
      title: "Usage & Quota Posture",
      source: "usage-summary",
      subtitle: "Live token spend and active quota window snapshot",
    },
    {
      id: "security-pending-approvals",
      title: "Pending Security Approvals",
      source: "pending-approvals",
      subtitle: "Actionable approval requests awaiting human review",
    },
  ],
};

const MEETINGS_MANIFEST: Record<string, unknown> = {
  schemaVersion: PLUGIN_SCHEMA_V2,
  id: "meetings",
  version: "1.0.0",
  displayName: "Meetings",
  description:
    "Optional chunked audio import, speaker diarization, synced playback, and structured analysis (default OFF; excluded from Vault).",
  entrySlot: "extensions",
  capabilities: ["readonly-panel", "quick-action"],
  panelSummary:
    "Optional ADR 0036 meetings workbench. Audio is isolated under CODEX_HUB_DATA/meetings/, excluded from Vault backups, requires explicit recording consent, and supports one-click hard delete.",
  quickAction: "open-meetings",
  quickActionLabel: "Open Meetings",
};

export const RAW_STARTER_MANIFESTS: readonly Record<string, unknown>[] = [
  INCIDENT_RUNBOOK_MANIFEST,
  PR_REVIEW_PROMPTS_MANIFEST,
  RELEASE_CHECKLIST_MANIFEST,
  SWARM_OPS_HUD_MANIFEST,
  SUPERPOWERS_TDD_MANIFEST,
  PAIR_CODING_PRESETS_MANIFEST,
  THREE_FILE_PLANNING_MANIFEST,
  SECURITY_AUDIT_PACK_MANIFEST,
  MEETINGS_MANIFEST,
];
