#!/usr/bin/env node
// Read-only live preflight and post-merge plan for refreshing the M13 PR stack.
// This program executes only `gh pr view`. It never executes `gh pr update-branch`.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "piqiuni/ai-agent-workspace";
const WORKFLOW = "ci.yml";
const PR_VIEW_FIELDS = "state,isDraft,baseRefName,headRefName,headRefOid";
const EXPECTED_CHECKS = Object.freeze(["test", "test-windows"]);
const SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export const M13_STACK = Object.freeze([
  { number: 421, head: "docs/m13-architecture", base: "main" },
  { number: 422, head: "feat/m13-foundation", base: "docs/m13-architecture" },
  { number: 423, head: "feat/m13-foundation-2", base: "feat/m13-foundation" },
  { number: 424, head: "feat/m13-foundation-3", base: "feat/m13-foundation-2" },
  { number: 425, head: "feat/m13-native-routes", base: "feat/m13-foundation-3" },
  { number: 426, head: "feat/m13-mobile-work-assistant", base: "feat/m13-native-routes" },
  { number: 427, head: "feat/m13-mobile-core-mvp", base: "feat/m13-mobile-work-assistant" },
]);

function globMatches(pattern, value) {
  const expression = pattern
    .split("*")
    .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${expression}$`).test(value);
}

function quotePowerShell(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function validateM13Stack(stack = M13_STACK) {
  if (stack.length === 0) throw new Error("M13 stack must not be empty");

  const numbers = new Set();
  const heads = new Set();
  const patterns = ["main", "docs/m13-*", "feat/m13-*"];
  for (const [index, entry] of stack.entries()) {
    if (numbers.has(entry.number)) throw new Error(`duplicate PR #${entry.number}`);
    if (heads.has(entry.head)) throw new Error(`duplicate head ${entry.head}`);
    numbers.add(entry.number);
    heads.add(entry.head);

    const expectedBase = index === 0 ? "main" : stack[index - 1].head;
    if (entry.base !== expectedBase) {
      throw new Error(`PR #${entry.number} base must be ${expectedBase}, received ${entry.base}`);
    }
    if (!patterns.some((pattern) => globMatches(pattern, entry.base))) {
      throw new Error(`CI does not cover PR #${entry.number} base ${entry.base}`);
    }
  }
}

export function buildPrViewArgs(number) {
  return ["pr", "view", String(number), "--repo", REPO, "--json", PR_VIEW_FIELDS];
}

function runReadOnlyGh(args) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
    windowsHide: true,
  });
}

export function parsePrView(raw, label = "gh pr view") {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("response is not an object");
    }
    return parsed;
  } catch (error) {
    throw new Error(`${label} returned invalid JSON: ${error.message}`);
  }
}

export function validatePrPreflight(step, snapshot, expectedHead = undefined) {
  const problems = [];
  if (snapshot?.state !== "OPEN") problems.push(`state=${snapshot?.state ?? "missing"} (expected OPEN)`);
  if (snapshot?.isDraft !== false) problems.push("isDraft must be false");
  if (snapshot?.baseRefName !== step.base) {
    problems.push(`baseRefName=${snapshot?.baseRefName ?? "missing"} (expected ${step.base})`);
  }
  if (snapshot?.headRefName !== step.head) {
    problems.push(`headRefName=${snapshot?.headRefName ?? "missing"} (expected ${step.head})`);
  }
  if (!SHA_PATTERN.test(snapshot?.headRefOid ?? "")) {
    problems.push("headRefOid is not a full commit SHA");
  }
  if (expectedHead !== undefined && snapshot?.headRefOid !== expectedHead) {
    problems.push(
      `headRefOid=${snapshot?.headRefOid ?? "missing"} (expected recorded ${expectedHead})`,
    );
  }
  if (problems.length > 0) {
    throw new Error(`PR #${step.number} preflight failed: ${problems.join("; ")}`);
  }
  return snapshot;
}

// Dependency injection keeps the live command path testable without any mutation.
export function collectM13StackSnapshot(stack = M13_STACK, runGh = runReadOnlyGh) {
  validateM13Stack(stack);
  return stack.map((step) => {
    const raw = runGh(buildPrViewArgs(step.number));
    const snapshot = parsePrView(raw, `PR #${step.number}`);
    validatePrPreflight(step, snapshot);
    return { ...step, oldHead: snapshot.headRefOid };
  });
}

export function buildM13CiRefreshPlan(liveStack) {
  validateM13Stack(liveStack);
  const seenHeads = new Set();
  for (const entry of liveStack) {
    if (!SHA_PATTERN.test(entry.oldHead ?? "")) {
      throw new Error(`PR #${entry.number} is missing a complete recorded old head`);
    }
    if (seenHeads.has(entry.oldHead)) {
      throw new Error(`duplicate recorded old head ${entry.oldHead}`);
    }
    seenHeads.add(entry.oldHead);
  }

  return liveStack.map((entry) => {
    const view = `gh pr view ${entry.number} --repo ${REPO}`;
    return {
      number: entry.number,
      head: entry.head,
      base: entry.base,
      refreshFrom: entry.base,
      oldHead: entry.oldHead,
      preflightCommand: `${view} --json ${PR_VIEW_FIELDS}`,
      refreshCommand: `gh pr update-branch ${entry.number} --repo ${REPO}`,
      captureHeadCommand: `$newHeadSha = ${view} --json headRefOid --jq .headRefOid`,
      verifyHeadCommand: `${view} --json ${PR_VIEW_FIELDS}`,
      verifyRunCommand:
        `gh run list --repo ${REPO} --workflow ${WORKFLOW} --commit $newHeadSha ` +
        "--limit 20 --json databaseId,headSha,event,status,conclusion,url",
      expectedChecks: [...EXPECTED_CHECKS],
    };
  });
}

export function renderM13CiRefreshPlan(plan) {
  const lines = [
    "# M13 stacked PR CI refresh plan",
    "",
    "Precondition: the #437 workflow change is merged to main and every target PR is still open.",
    "The planner performed only read-only gh pr view calls. The commands below are emitted for",
    "an authorized operator and are not executed by this script.",
    "Run steps in order, never force-push or close a PR, and abort on any preflight mismatch.",
    "Each update-branch must create a distinct new head; old-head checks never count.",
    "",
    "## Read-only preflight helper",
    "",
    "```powershell",
    "$ErrorActionPreference = 'Stop'",
    "function Assert-SovrelPrState {",
    "  param([int]$Number, [string]$BaseRef, [string]$HeadRef, [string]$ExpectedHead)",
    `  $json = gh pr view $Number --repo ${quotePowerShell(REPO)} --json ${PR_VIEW_FIELDS}`,
    "  if ($LASTEXITCODE -ne 0) { throw \"PR #$Number gh pr view preflight failed; abort.\" }",
    "  $pr = $json | ConvertFrom-Json",
    "  if (",
    "    $pr.state -ne 'OPEN' -or",
    "    $pr.isDraft -ne $false -or",
    "    $pr.baseRefName -ne $BaseRef -or",
    "    $pr.headRefName -ne $HeadRef -or",
    "    $pr.headRefOid -ne $ExpectedHead",
    "  ) {",
    "    throw \"PR #$Number topology drifted; abort before gh pr update-branch.\"",
    "  }",
    "  return $pr",
    "}",
    "```",
    "",
  ];

  for (const [index, step] of plan.entries()) {
    const preflightCall =
      `$null = Assert-SovrelPrState -Number ${step.number} -BaseRef ${quotePowerShell(step.base)} ` +
      `-HeadRef ${quotePowerShell(step.head)} -ExpectedHead $oldHeadSha`;
    const postflightCall =
      `$null = Assert-SovrelPrState -Number ${step.number} -BaseRef ${quotePowerShell(step.base)} ` +
      `-HeadRef ${quotePowerShell(step.head)} -ExpectedHead $newHeadSha`;
    lines.push(
      `## ${index + 1}. PR #${step.number}: ${step.head} <- ${step.refreshFrom}`,
      "",
      `Recorded old head: \`${step.oldHead}\``,
      "",
      "```powershell",
      `$oldHeadSha = ${quotePowerShell(step.oldHead)}`,
      preflightCall,
      step.refreshCommand,
      `if ($LASTEXITCODE -ne 0) { throw "PR #${step.number} update-branch failed; stop." }`,
      step.captureHeadCommand,
      "if (",
      "  $LASTEXITCODE -ne 0 -or",
      "  [string]::IsNullOrWhiteSpace($newHeadSha) -or",
      "  $newHeadSha -eq $oldHeadSha",
      `) { throw "PR #${step.number} did not produce a distinct new head; abort." }`,
      postflightCall,
      step.verifyRunCommand,
      "if ($LASTEXITCODE -ne 0) { throw \"CI run lookup failed; do not mark verified.\" }",
      "```",
      "",
      `Pass only when the PR reports a distinct new head SHA and ${step.expectedChecks.join(" + ")} ` +
        "are successful for that exact SHA on a pull_request run. Record the run/job links.",
      "",
    );
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log("usage: node scripts/plan-m13-ci-refresh.mjs");
    console.log("Performs read-only gh pr view checks, then prints the post-merge refresh plan.");
    return;
  }
  if (args.length > 0) {
    console.error("usage: node scripts/plan-m13-ci-refresh.mjs");
    process.exit(2);
  }

  try {
    const liveStack = collectM13StackSnapshot();
    process.stdout.write(renderM13CiRefreshPlan(buildM13CiRefreshPlan(liveStack)));
  } catch (error) {
    console.error(`[plan-m13-ci-refresh] ${error.message}`);
    process.exit(1);
  }
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  main();
}
