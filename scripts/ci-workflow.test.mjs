import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  M13_STACK,
  buildM13CiRefreshPlan,
  collectM13StackSnapshot,
  renderM13CiRefreshPlan,
  validateM13Stack,
  validatePrPreflight,
} from "./plan-m13-ci-refresh.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflowDir = path.join(repoRoot, ".github", "workflows");
const ciWorkflowPath = path.join(workflowDir, "ci.yml");
const releaseWorkflowPath = path.join(workflowDir, "release.yml");

function globMatches(pattern, value) {
  const expression = pattern
    .split("*")
    .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${expression}$`).test(value);
}

function readWorkflow(file) {
  const raw = fs.readFileSync(file, "utf8");
  assert.equal(raw.includes("\t"), false, `${path.basename(file)} must not contain tab characters`);
  assert.ok(raw.split(/\r?\n/).length <= 800, `${path.basename(file)} must stay within the 800-line limit`);
  return raw;
}

function workflowTriggerNames(source) {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((line) => /^on:\s*$/.test(line));
  assert.ok(start >= 0, "workflow must declare a top-level on: block");

  const names = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const indent = /^ */.exec(line)[0].length;
    if (indent === 0) break;
    if (indent === 2) {
      const match = /^  ([A-Za-z0-9_-]+):/.exec(line);
      assert.ok(match, `unsupported on: trigger line: ${line}`);
      names.push(match[1]);
    }
  }
  return names;
}

function assertNoPullRequestTriggers(label, source) {
  const forbidden = workflowTriggerNames(source).filter((name) =>
    ["pull_request", "pull_request_target"].includes(name),
  );
  assert.deepEqual(forbidden, [], `${label} must not use pull request triggers`);
}

function renderTemplate(template, context) {
  return template
    .replace(/\$\{\{\s*github\.workflow\s*\}\}/g, context.workflow)
    .replace(/\$\{\{\s*github\.event_name\s*\}\}/g, context.eventName)
    .replace(
      /\$\{\{\s*github\.event\.pull_request\.number \|\| github\.ref\s*\}\}/g,
      context.prNumber ?? context.ref,
    )
    .replace(
      /\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/g,
      String(context.eventName === "pull_request"),
    );
}

function concurrencyContract(source) {
  const group = /^  group:\s*(\S.*)$/m.exec(source);
  const cancel = /^  cancel-in-progress:\s*(\S.*)$/m.exec(source);
  assert.ok(group, "workflow must declare a concurrency group");
  assert.ok(cancel, "workflow must declare cancel-in-progress");
  return { group: group[1].trim(), cancel: cancel[1].trim() };
}

function fixtureSha(number) {
  return number.toString(16).padStart(40, "0");
}

function goodM13Snapshots() {
  return new Map(
    M13_STACK.map((entry) => [
      entry.number,
      {
        state: "OPEN",
        isDraft: false,
        baseRefName: entry.base,
        headRefName: entry.head,
        headRefOid: fixtureSha(entry.number),
      },
    ]),
  );
}

function collectFixtureStack(snapshots, calls = []) {
  return collectM13StackSnapshot(M13_STACK, (args) => {
    calls.push(args);
    return JSON.stringify(snapshots.get(Number(args[2])));
  });
}

test("CI triggers main gates and every current M13 stack target without duplicate branch pushes", () => {
  const raw = readWorkflow(ciWorkflowPath);

  assert.match(raw, /^on:\s*$/m);
  assert.match(raw, /^  push:\s*\n    branches:\s*\[main\]\s*$/m);
  assert.match(
    raw,
    /^  pull_request:\s*\n    branches:\s*\n      - main\s*\n      - "docs\/m13-\*"\s*\n      - "feat\/m13-\*"\s*$/m,
  );
  assert.match(raw, /^  workflow_dispatch:\s*$/m);

  const prPatterns = ["main", "docs/m13-*", "feat/m13-*"];
  for (const branch of M13_STACK.map((entry) => entry.base)) {
    assert.ok(
      prPatterns.some((pattern) => globMatches(pattern, branch)),
      `${branch} must match an explicit pull_request target`,
    );
  }

  assert.equal(/^  push:\s*\n(?:    .+\n){0,2}      - "?(?:docs|feat)\/m13-/m.test(raw), false);
  assert.equal(/^\s*pull_request_target\s*:/m.test(raw), false);
});

test("CI retains the main quality gates and prevents redundant or credential-bearing runs", () => {
  const raw = readWorkflow(ciWorkflowPath);
  const mobileRaw = readWorkflow(path.join(workflowDir, "mobile-ci.yml"));
  const releaseRaw = readWorkflow(releaseWorkflowPath);

  for (const pattern of [
    /^permissions:\s*\n  contents: read\s*$/m,
    /npm ci/,
    /npm run typecheck/,
    /npm run check:lines/,
    /npm run check:i18n/,
    /npm test/,
    /npm run build/,
    /cargo test --manifest-path src-tauri\/Cargo\.toml --lib/,
    /node scripts\/ci-rust-tests\.mjs/,
  ]) {
    assert.match(raw, pattern);
  }

  assert.equal((raw.match(/persist-credentials: false/g) ?? []).length, 2);
  assert.equal(/\bwrite-all\b|:\s*write\b/.test(raw), false);
  assert.equal(/\bsecrets\s*:\s*inherit\b|\$\{\{\s*secrets\./.test(raw), false);

  assert.match(raw, /^concurrency:\s*$/m);
  const concurrency = concurrencyContract(raw);
  const renderGroup = (context) =>
    renderTemplate(concurrency.group, { workflow: "ci", ...context });
  const renderCancel = (context) =>
    renderTemplate(concurrency.cancel, { workflow: "ci", ...context }) === "true";
  const pushMain = { eventName: "push", ref: "refs/heads/main" };
  const dispatchMain = { eventName: "workflow_dispatch", ref: "refs/heads/main" };
  const pullRequest = {
    eventName: "pull_request",
    ref: "refs/pull/437/merge",
    prNumber: 437,
  };

  assert.notEqual(
    renderGroup(pushMain),
    renderGroup(dispatchMain),
    "manual dispatch on main must not join the push-main concurrency group",
  );
  assert.equal(renderCancel(pushMain), false);
  assert.equal(renderCancel(dispatchMain), false);
  assert.equal(renderCancel(pullRequest), true);
  assert.match(renderGroup(pullRequest), /pull_request.*437$/);

  assert.equal(/\bpull_request_target\s*:/.test(mobileRaw), false);
  assert.match(mobileRaw, /^permissions:\s*\n  contents: read\s*$/m);
  assert.equal((mobileRaw.match(/persist-credentials: false/g) ?? []).length, 1);
  assert.equal(/\bwrite-all\b|:\s*write\b/.test(mobileRaw), false);
  assert.equal(/\bsecrets\s*:\s*inherit\b|\$\{\{\s*secrets\./.test(mobileRaw), false);
  const mobileConcurrency = concurrencyContract(mobileRaw);
  const renderMobileGroup = (context) =>
    renderTemplate(mobileConcurrency.group, { workflow: "mobile-ci", ...context });
  const renderMobileCancel = (context) =>
    renderTemplate(mobileConcurrency.cancel, { workflow: "mobile-ci", ...context }) === "true";
  assert.notEqual(renderMobileGroup(pushMain), renderMobileGroup(dispatchMain));
  assert.equal(renderMobileCancel(pushMain), false);
  assert.equal(renderMobileCancel(dispatchMain), false);
  assert.equal(renderMobileCancel(pullRequest), true);
  assert.match(renderMobileGroup(pullRequest), /pull_request.*437$/);

  assertNoPullRequestTriggers("release.yml", releaseRaw);
  const workflowsWithPullRequest = fs
    .readdirSync(workflowDir)
    .filter((file) => /\.ya?ml$/.test(file))
    .filter((file) => {
      const source = fs.readFileSync(path.join(workflowDir, file), "utf8");
      return workflowTriggerNames(source).some((name) =>
        ["pull_request", "pull_request_target"].includes(name),
      );
    });
  assert.deepEqual(workflowsWithPullRequest.sort(), ["ci.yml", "mobile-ci.yml"]);
});

test("pull-request trigger guard rejects both untrusted trigger forms", () => {
  const fixture = (trigger) =>
    `name: bad\non:\n  push:\n    tags: ["v*"]\n  ${trigger}:\n    types: [opened]\njobs:\n  noop:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n`;

  assert.throws(
    () => assertNoPullRequestTriggers("bad-pull-request.yml", fixture("pull_request")),
    /must not use pull request triggers/,
  );
  assert.throws(
    () =>
      assertNoPullRequestTriggers("bad-target.yml", fixture("pull_request_target")),
    /must not use pull request triggers/,
  );
});

test("live preflight is read-only and accepts the exact open, non-draft M13 topology", () => {
  const calls = [];
  const liveStack = collectFixtureStack(goodM13Snapshots(), calls);

  assert.equal(liveStack.length, M13_STACK.length);
  assert.deepEqual(
    liveStack.map((entry) => entry.oldHead),
    M13_STACK.map((entry) => fixtureSha(entry.number)),
  );
  assert.equal(calls.length, M13_STACK.length);
  for (const args of calls) {
    assert.equal(args[0], "pr");
    assert.equal(args[1], "view");
    assert.ok(args.includes("state,isDraft,baseRefName,headRefName,headRefOid"));
    assert.equal(args.some((arg) => String(arg).includes("update-branch")), false);
  }
});

test("live preflight aborts on closed, draft, and topology drift before producing a mutation plan", () => {
  const driftedCases = [
    ["closed", (snapshot) => ({ ...snapshot, state: "CLOSED" }), /state=CLOSED/],
    ["draft", (snapshot) => ({ ...snapshot, isDraft: true }), /isDraft must be false/],
    [
      "wrong base",
      (snapshot) => ({ ...snapshot, baseRefName: "main" }),
      /baseRefName=main/,
    ],
    [
      "wrong head ref",
      (snapshot) => ({ ...snapshot, headRefName: "feat/drifted" }),
      /headRefName=feat\/drifted/,
    ],
  ];

  for (const [label, mutate, expected] of driftedCases) {
    const snapshots = goodM13Snapshots();
    const step = M13_STACK[2];
    const snapshot = mutate(snapshots.get(step.number));
    snapshots.set(step.number, snapshot);
    assert.throws(
      () => collectFixtureStack(snapshots),
      (error) => expected.test(error.message),
      `${label} fixture must abort during read-only preflight`,
    );
  }

  const step = M13_STACK[2];
  const snapshot = goodM13Snapshots().get(step.number);
  assert.throws(
    () => validatePrPreflight(step, snapshot, fixtureSha(999)),
    /expected recorded/,
  );
});

test("post-merge M13 refresh plan is ordered, exact-SHA verifiable, and never implies historical success", () => {
  validateM13Stack();
  const liveStack = collectFixtureStack(goodM13Snapshots());
  const plan = buildM13CiRefreshPlan(liveStack);
  const rendered = renderM13CiRefreshPlan(plan);
  const workflowDocs = fs.readFileSync(path.join(repoRoot, "docs", "github-workflow.md"), "utf8");

  assert.deepEqual(
    plan.map((step) => step.number),
    [421, 422, 423, 424, 425, 426, 427],
  );
  assert.equal(plan[0].refreshFrom, "main");
  for (let index = 1; index < plan.length; index += 1) {
    assert.equal(plan[index].refreshFrom, plan[index - 1].head);
  }
  for (const step of plan) {
    assert.equal(step.oldHead, fixtureSha(step.number));
    assert.match(step.preflightCommand, /gh pr view .*state,isDraft,baseRefName,headRefName,headRefOid/);
    assert.match(step.refreshCommand, new RegExp(`gh pr update-branch ${step.number}`));
    assert.match(step.captureHeadCommand, /^\$newHeadSha = gh pr view .* --json headRefOid --jq \.headRefOid$/);
    assert.match(
      step.verifyRunCommand,
      /gh run list .*ci\.yml --commit \$newHeadSha.*databaseId,headSha,event,status,conclusion,url/,
    );
    assert.deepEqual(step.expectedChecks, ["test", "test-windows"]);
    assert.ok(rendered.includes(`PR #${step.number}: ${step.head} <- ${step.refreshFrom}`));
    assert.ok(rendered.includes(`$oldHeadSha = '${step.oldHead}'`));
  }
  assert.match(rendered, /state -ne 'OPEN'/);
  assert.match(rendered, /isDraft -ne \$false/);
  assert.match(rendered, /baseRefName -ne \$BaseRef/);
  assert.match(rendered, /headRefName -ne \$HeadRef/);
  assert.match(rendered, /headRefOid -ne \$ExpectedHead/);
  assert.match(rendered, /\$newHeadSha -eq \$oldHeadSha/);
  assert.match(rendered, /did not produce a distinct new head/);
  assert.match(rendered, /old-head checks never count/);
  assert.match(rendered, /successful for that exact SHA on a pull_request run/);
  assert.match(rendered, /gh pr view \$Number .*--json state,isDraft,baseRefName,headRefName,headRefOid/);
  assert.ok(rendered.includes(plan[0].captureHeadCommand));
  assert.match(workflowDocs, /node scripts\/plan-m13-ci-refresh\.mjs/);
  assert.match(workflowDocs, /#421–#427/);
});
