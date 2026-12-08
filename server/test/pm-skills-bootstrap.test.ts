import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { McpSkillsError } from "../src/mcpSkills/fsFence.js";
import { previewOrBootstrapProjectPm, previewOrSyncPmSkills } from "../src/pm/bootstrap.js";
import { getBuiltinPmSkill, listBuiltinPmSkills } from "../src/pm/builtinSkills.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-pm-bootstrap-test-"));
const dataDir = path.join(tempRoot, "data");
const skillsHome = path.join(tempRoot, "skills-home");
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SKILLS_HOME = skillsHome;

after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* ignore cleanup on Windows locks */
  }
});

test("builtin PM skills bundle sovrel-pm-plan, triage, and deliver with valid SKILL.md", () => {
  const skills = listBuiltinPmSkills();
  assert.deepEqual(
    skills.map((s) => s.id),
    ["sovrel-pm-plan", "sovrel-pm-triage", "sovrel-pm-deliver"],
  );
  const plan = getBuiltinPmSkill("sovrel-pm-plan");
  assert.ok(plan);
  assert.match(plan.content, /^---\s*\nname: sovrel-pm-plan/m);
  assert.match(plan.content, /```sovrel-issue-draft/);
});

test("previewOrBootstrapProjectPm supports dry-run, safe creation, and preserves existing user files", () => {
  const repo = path.join(tempRoot, "repo-bootstrap");
  fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
  fs.writeFileSync(path.join(repo, "docs", "roadmap.md"), "# Custom User Roadmap\n", "utf8");

  const dry = previewOrBootstrapProjectPm(repo, {
    mode: "markdown",
    dryRun: true,
    projectName: "Demo App",
  });
  assert.equal(dry.dryRun, true);
  assert.equal(
    dry.files.find((f) => f.path === "docs/roadmap.md")?.action,
    "skipped_exists",
  );
  assert.equal(
    dry.files.find((f) => f.path === ".sovrel/pm.json")?.action,
    "would_create",
  );
  assert.equal(fs.existsSync(path.join(repo, ".sovrel", "pm.json")), false);

  const applied = previewOrBootstrapProjectPm(repo, {
    mode: "markdown",
    dryRun: false,
    includeGitHubTemplates: true,
    projectName: "Demo App",
  });
  assert.equal(applied.files.find((f) => f.path === ".sovrel/pm.json")?.action, "created");
  assert.equal(
    applied.files.find((f) => f.path === ".github/ISSUE_TEMPLATE/sovrel-work-item.md")?.action,
    "created",
  );
  assert.equal(fs.readFileSync(path.join(repo, "docs", "roadmap.md"), "utf8"), "# Custom User Roadmap\n");

  // Traversal outside repo must fail closed.
  assert.throws(
    () => previewOrBootstrapProjectPm(repo, { mdRoot: "../../outside" }),
    (err: unknown) => err instanceof McpSkillsError && err.status === 403,
  );
});

test("previewOrSyncPmSkills and skillsManager.installBuiltinPmSkills install PM skills under fenced scopes", async () => {
  const repo = path.join(tempRoot, "repo-skills");
  fs.mkdirSync(repo, { recursive: true });

  const syncDry = previewOrSyncPmSkills(repo, {
    targets: ["agents", "claude", "codex"],
    dryRun: true,
  });
  assert.equal(syncDry.length, 9);
  assert.ok(syncDry.every((entry) => entry.action === "would_create"));

  const syncReal = previewOrSyncPmSkills(repo, {
    targets: ["agents", "codex"],
    dryRun: false,
  });
  assert.equal(syncReal.length, 6);
  assert.ok(fs.existsSync(path.join(repo, ".agents", "skills", "sovrel-pm-plan", "SKILL.md")));
  assert.ok(fs.existsSync(path.join(repo, ".codex", "skills", "sovrel-pm-deliver", "SKILL.md")));

  // Existing customized skill stays untouched unless overwrite: true.
  const customFile = path.join(repo, ".agents", "skills", "sovrel-pm-triage", "SKILL.md");
  fs.writeFileSync(customFile, "# custom\n", "utf8");
  const skipped = previewOrSyncPmSkills(repo, { targets: ["agents"], overwrite: false });
  assert.equal(
    skipped.find((f) => f.path === ".agents/skills/sovrel-pm-triage/SKILL.md")?.action,
    "skipped_exists",
  );
  assert.equal(fs.readFileSync(customFile, "utf8"), "# custom\n");

  const dbMod = await import("../src/db.js");
  const authMod = await import("../src/auth.js");
  const mgr = await import("../src/mcpSkills/skillsManager.js");

  const user = dbMod.createUser({
    id: "u-skills-pm",
    username: "pm_skills",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });
  dbMod.insertHost(user.id, "local", { name: "Local", kind: "local", enabled: true });
  dbMod.insertProject(user.id, "proj-skills", "Repo Skills");
  dbMod.insertWorkspace({
    id: "ws-skills",
    userId: user.id,
    projectId: "proj-skills",
    hostId: "local",
    cwd: repo,
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });
  dbMod.savePathMapping({
    userId: user.id,
    hostId: "local",
    workspaceId: "ws-skills",
    localRoot: repo,
    hostRoot: repo,
    state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: skillsHome,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });

  const installed = mgr.installBuiltinPmSkills(user.id, {
    workspaceId: "ws-skills",
    includeGlobalCodex: true,
  });
  assert.equal(installed.length, 9);

  const listed = mgr.listSkills(user.id, { workspaceId: "ws-skills" });
  assert.ok(listed.skills.some((s) => s.scope === "project" && s.source === "claude" && s.id === "sovrel-pm-plan"));
  assert.ok(listed.skills.some((s) => s.scope === "global" && s.source === "codex" && s.id === "sovrel-pm-deliver"));
});
