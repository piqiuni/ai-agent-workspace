#!/usr/bin/env node
// Post-merge, read-only plan for refreshing the M13 PR stack so CI evaluates
// the updated workflow revision without inventing checks for an old head SHA.
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "piqiuni/ai-agent-workspace";
const WORKFLOW = "ci.yml";
const EXPECTED_CHECKS = Object.freeze(["test", "test-windows"]);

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

export function buildM13CiRefreshPlan(stack = M13_STACK) {
  validateM13Stack(stack);
  return stack.map((entry, index) => {
    const refreshFrom = index === 0 ? "main" : stack[index - 1].head;
    const pr = `gh pr view ${entry.number} --repo ${REPO}`;
    return {
      number: entry.number,
      head: entry.head,
      base: entry.base,
      refreshFrom,
      refreshCommand: `gh pr update-branch ${entry.number} --repo ${REPO}`,
      captureHeadCommand: `$newHeadSha = ${pr} --json headRefOid --jq .headRefOid`,
      verifyHeadCommand: `${pr} --json headRefOid,baseRefName,headRefName,statusCheckRollup,url`,
      verifyRunCommand:
        `gh run list --repo ${REPO} --workflow ${WORKFLOW} --commit <NEW_HEAD_SHA> ` +
        "--limit 20 --json databaseId,headSha,event,status,conclusion,url",
      expectedChecks: [...EXPECTED_CHECKS],
    };
  });
}

export function renderM13CiRefreshPlan(plan = buildM13CiRefreshPlan()) {
  const lines = [
    "# M13 stacked PR CI refresh plan",
    "",
    "Precondition: the #437 workflow change is merged to main and every target PR is still open.",
    "Run the steps in order without force-pushing or closing any PR. Stop on conflict.",
    "Each update-branch creates a new head commit for that PR; old-head checks do not count.",
    "",
  ];

  for (const [index, step] of plan.entries()) {
    lines.push(
      `## ${index + 1}. PR #${step.number}: ${step.head} <- ${step.refreshFrom}`,
      "",
      "```powershell",
      step.refreshCommand,
      step.captureHeadCommand,
      step.verifyHeadCommand,
      step.verifyRunCommand.replace("<NEW_HEAD_SHA>", "$newHeadSha"),
      "```",
      "",
      `Pass only when the PR reports a new head SHA and ${step.expectedChecks.join(" + ")} ` +
        "are successful for that exact SHA on a pull_request run. Record the run/job links.",
      "",
    );
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length > 0) {
    console.error("usage: node scripts/plan-m13-ci-refresh.mjs");
    process.exit(2);
  }
  process.stdout.write(renderM13CiRefreshPlan());
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  main();
}
