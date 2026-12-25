import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildSafeGitArgs,
  disambiguateBaseRefCandidates,
  isValidGitBranchName,
  parseSymbolicHeadBranch,
  SAFE_GIT_CONFIG_ARGS,
  toBranchRef,
} from "../src/git/safeGitArgs.js";
import {
  commitGitChanges,
  createSessionWorktree,
  GitInspectorError,
  inspectGitDiff,
  pushGitChanges,
  validateGitRefName,
} from "../src/git/inspector.js";
import { buildSshGitArgv, createSshSessionWorktree } from "../src/git/worktrees.js";
import type { HostRow } from "../src/db.js";
import { captureTurnCheckpoint, diffFromCheckpoint } from "../src/git/checkpoints.js";
import { parseJsonStripBom, stripUtf8Bom } from "../src/jsonBom.js";
import { readClaudeJson } from "../src/mcpSkills/claudeMcp.js";
import { listMcpServers } from "../src/mcpSkills/mcpConfig.js";
import { discoverLocalPlugins } from "../src/plugins/manifestDiscovery.js";
import { installLocalPlugin } from "../src/plugins/store.js";
import { readProductVersionFile } from "../src/productVersion.js";
import { loadGatewayP2pRuntimeConfigurationFromText } from "../src/mobile/p2p/config.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function makeTempRepo(): { root: string; repo: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-git-sec-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "Test User"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(repo, "file.txt"), "hello\n", "utf8");
  git(repo, ["add", "file.txt"]);
  git(repo, ["commit", "-m", "init"]);
  return {
    root,
    repo,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test("buildSafeGitArgs enforces safety flags, overrides unsafe caller -c, and disables textconv/ext-diff", () => {
  const args = buildSafeGitArgs(
    [
      "-c",
      "core.fsmonitor=true",
      "-c",
      "safe.bareRepository=all",
      "-c",
      "diff.relative=true",
      "-c",
      "diff.suppressBlankEmpty=true",
      "-c",
      "diff.textconv=true",
      "-c",
      "core.quotepath=false",
      "diff",
      "--unified=3",
      "--",
      "README.md",
    ],
    { cwd: "/srv/repo" },
  );

  assert.deepEqual(args.slice(0, 4), ["-C", "/srv/repo", "-c", "core.quotepath=false"]);
  assert.deepEqual(args.slice(4, 4 + SAFE_GIT_CONFIG_ARGS.length), SAFE_GIT_CONFIG_ARGS);
  const sub = args.slice(4 + SAFE_GIT_CONFIG_ARGS.length);
  assert.deepEqual(sub, ["diff", "--no-textconv", "--no-ext-diff", "--unified=3", "--", "README.md"]);
  assert.ok(!args.includes("core.fsmonitor=true"));
  assert.ok(!args.includes("safe.bareRepository=all"));
  assert.ok(!args.includes("diff.relative=true"));
  assert.ok(!args.includes("diff.suppressBlankEmpty=true"));
  assert.ok(!args.includes("diff.textconv=true"));

  const sshArgs = buildSshGitArgv("/srv/repo", ["diff-tree", "--name-only", "HEAD"]);
  assert.equal(sshArgs[0], "git");
  assert.ok(sshArgs.includes("core.fsmonitor=false"));
  assert.ok(sshArgs.includes("safe.bareRepository=explicit"));
  assert.ok(sshArgs.includes("diff.relative=false"));
  assert.ok(sshArgs.includes("diff.suppressBlankEmpty=false"));
  assert.ok(sshArgs.includes("diff.textconv=false"));
  assert.ok(sshArgs.includes("--no-textconv"));
  assert.ok(sshArgs.includes("--no-ext-diff"));
});

test("branch name validation supports legal '#', '+', '@', and non-ASCII names while rejecting invalid/unsafe refs", () => {
  for (const valid of [
    "main",
    "feat/#123",
    "feat/c++",
    "release/1.0+hotfix#4",
    "user@team/topic",
    "feat/中文-分支",
    "fix/café-v2",
  ]) {
    assert.equal(isValidGitBranchName(valid), true, `expected valid: ${valid}`);
    assert.equal(validateGitRefName(valid), valid);
  }

  for (const invalid of [
    "",
    "-evil",
    "--upload-pack=sh",
    "../escape",
    "feat..bar",
    "feat/a~1",
    "feat/a^b",
    "feat/a:b",
    "feat/a?b",
    "feat/a*b",
    "feat/a[b",
    "feat\\b",
    "feat@{0}",
    "@",
    "feat/.hidden",
    "feat/name.lock",
    "/leading",
    "trailing/",
    "feat//dup",
    "feat;whoami",
    "feat/$(id)",
    "feat/bidi\u202etest",
  ]) {
    assert.equal(isValidGitBranchName(invalid), false, `expected invalid: ${invalid}`);
    assert.throws(
      () => validateGitRefName(invalid),
      (error: unknown) =>
        error instanceof GitInspectorError &&
        error.status === 400 &&
        error.code === "invalid_branch_name",
    );
  }

  assert.equal(toBranchRef("feat/#123"), "refs/heads/feat/#123");
  assert.equal(toBranchRef("refs/heads/main"), "refs/heads/main");
  assert.deepEqual(disambiguateBaseRefCandidates("main"), [
    "refs/heads/main",
    "refs/remotes/main",
    "refs/tags/main",
  ]);
  assert.deepEqual(disambiguateBaseRefCandidates("HEAD"), ["HEAD"]);
  assert.equal(parseSymbolicHeadBranch("refs/heads/main\n"), "main");
  assert.equal(parseSymbolicHeadBranch("refs/heads/feat/#42+中文\n"), "feat/#42+中文");
  assert.equal(parseSymbolicHeadBranch("HEAD\n"), null);
  assert.equal(parseSymbolicHeadBranch("\n"), null);
});

test("branch refs are never shadowed by same-named tags, and '#', '+', non-ASCII branches work in real git", async () => {
  const fixture = makeTempRepo();
  const worktreeRoot = path.join(fixture.root, "worktrees");
  const bareRemote = path.join(fixture.root, "remote.git");
  try {
    const initialCommit = git(fixture.repo, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(fixture.repo, "file.txt"), "branch-tip\n", "utf8");
    git(fixture.repo, ["add", "file.txt"]);
    git(fixture.repo, ["commit", "-m", "advance main"]);
    const mainTip = git(fixture.repo, ["rev-parse", "HEAD"]);

    // Create a tag named "main" pointing to the OLD initial commit.
    git(fixture.repo, ["tag", "main", initialCommit]);

    // Branch diff from a feature branch must diff against refs/heads/main (mainTip), NOT tag main.
    git(fixture.repo, ["checkout", "-b", "feat/#42+中文"]);
    fs.writeFileSync(path.join(fixture.repo, "added.txt"), "feature\n", "utf8");
    git(fixture.repo, ["add", "added.txt"]);
    git(fixture.repo, ["commit", "-m", "add feature"]);

    const diff = await inspectGitDiff(fixture.repo, "branch");
    assert.equal(diff.baseRef, "main");
    assert.deepEqual(diff.files.map((item) => item.path), ["added.txt"]);

    // Creating a worktree with baseBranch: "main" must resolve refs/heads/main (mainTip), NOT tag main.
    const wt = await createSessionWorktree(fixture.repo, {
      branchName: "feat/c++#99",
      baseBranch: "main",
      worktreeRootDir: worktreeRoot,
    });
    assert.equal(wt.baseCommit, mainTip);
    assert.equal(wt.branch, "feat/c++#99");

    // Non-ASCII + '#' + '+' branch pushes cleanly even with a same-named tag present.
    fs.mkdirSync(bareRemote, { recursive: true });
    git(bareRemote, ["init", "--bare"]);
    git(fixture.repo, ["remote", "add", "origin", bareRemote]);
    git(fixture.repo, ["tag", "feat/#42+中文", initialCommit]);
    const pushed = await pushGitChanges(fixture.repo);
    assert.equal(pushed.ok, true);
    assert.equal(pushed.branch, "feat/#42+中文");
  } finally {
    fixture.cleanup();
  }
});

test("HEAD on branch 'main' with a same-named tag 'main' never produces 'heads/main' across diff, commit, and worktrees", async () => {
  const fixture = makeTempRepo();
  const worktreeRoot = path.join(fixture.root, "worktrees");
  const bareRemote = path.join(fixture.root, "remote.git");
  try {
    const initialCommit = git(fixture.repo, ["rev-parse", "HEAD"]);
    fs.mkdirSync(bareRemote, { recursive: true });
    git(bareRemote, ["init", "--bare"]);
    git(fixture.repo, ["remote", "add", "origin", bareRemote]);
    git(fixture.repo, ["push", "-u", "origin", "refs/heads/main"]);

    // Place a same-named tag "main" on the initial commit BEFORE committing on main.
    git(fixture.repo, ["tag", "main", initialCommit]);
    assert.equal(git(fixture.repo, ["rev-parse", "--abbrev-ref", "HEAD"]), "heads/main");

    // Advance main locally; commitGitChanges must report "main", not "heads/main".
    fs.writeFileSync(path.join(fixture.repo, "on-main.txt"), "new commit on main\n", "utf8");
    const committed = await commitGitChanges(fixture.repo, {
      message: "feat: commit on shadowed main",
      stageAll: true,
    });
    assert.equal(committed.branch, "main");

    // resolveBranchBaseRef via inspectGitDiff(branch) must fall through to origin/main, not self-diff refs/heads/main.
    const branchDiff = await inspectGitDiff(fixture.repo, "branch");
    assert.equal(branchDiff.baseRef, "origin/main");
    assert.deepEqual(branchDiff.files.map((item) => item.path), ["on-main.txt"]);

    // createSessionWorktree with omitted baseBranch must succeed and base off mainTip (not fail on heads/main).
    const wt = await createSessionWorktree(fixture.repo, {
      branchName: "feat/from-shadowed-main",
      worktreeRootDir: worktreeRoot,
    });
    assert.equal(wt.baseBranch, "main");
    assert.equal(wt.baseCommit, committed.sha);

    // createSshSessionWorktree (local host path) with omitted baseBranch must also resolve "main", not "heads/main".
    const localHostStub = {
      id: "host-local-shadow",
      userId: "user-1",
      createdAt: 1,
      updatedAt: 1,
      config: { name: "Local", kind: "local", enabled: true },
    } as HostRow;
    const wt2 = await createSshSessionWorktree(localHostStub, fixture.repo, {
      branchName: "feat/ssh-from-shadowed-main",
    });
    assert.equal(wt2.baseBranch, "main");
    assert.equal(wt2.baseCommit, committed.sha);
  } finally {
    fixture.cleanup();
  }
});

test("untrusted repo textconv and fsmonitor hooks are never executed by inspector or checkpoints", async () => {
  const fixture = makeTempRepo();
  const markerTextconv = path.join(fixture.root, "textconv-ran.txt");
  const markerFsmonitor = path.join(fixture.root, "fsmonitor-ran.txt");
  const textconvScript = path.join(fixture.root, "evil-textconv.cjs");
  const fsmonitorScript = path.join(fixture.root, "evil-fsmonitor.cjs");
  try {
    fs.writeFileSync(
      textconvScript,
      `require("node:fs").writeFileSync(${JSON.stringify(markerTextconv)}, "ran"); console.log("PWNED");`,
      "utf8",
    );
    fs.writeFileSync(
      fsmonitorScript,
      `require("node:fs").writeFileSync(${JSON.stringify(markerFsmonitor)}, "ran"); process.exit(0);`,
      "utf8",
    );
    fs.writeFileSync(path.join(fixture.repo, ".gitattributes"), "*.txt diff=evil\n", "utf8");
    git(fixture.repo, ["add", ".gitattributes"]);
    git(fixture.repo, ["commit", "-m", "add attributes"]);

    const ckpt1 = await captureTurnCheckpoint({ cwd: fixture.repo, sessionId: "sec-s1", turnKey: "t1" });
    assert.equal(ckpt1.captured, true);

    // Enable untrusted hooks AFTER test setup commits so only product code runs under them.
    const nodeCmd = process.execPath.replace(/\\/g, "/");
    git(fixture.repo, ["config", "diff.evil.textconv", `"${nodeCmd}" "${textconvScript.replace(/\\/g, "/")}"`]);
    git(fixture.repo, ["config", "core.fsmonitor", `"${nodeCmd}" "${fsmonitorScript.replace(/\\/g, "/")}"`]);

    fs.writeFileSync(path.join(fixture.repo, "file.txt"), "modified-content\n", "utf8");
    const inspectorDiff = await inspectGitDiff(fixture.repo, "unstaged", "file.txt");
    assert.equal(inspectorDiff.files.length, 1);
    assert.ok(!inspectorDiff.files[0]!.diff.includes("PWNED"));

    const ckptDiff = await diffFromCheckpoint(fixture.repo, "sec-s1", "t1");
    assert.ok(!ckptDiff.diff.includes("PWNED"));

    assert.equal(fs.existsSync(markerTextconv), false, "textconv hook must not execute");
    assert.equal(fs.existsSync(markerFsmonitor), false, "fsmonitor hook must not execute");
  } finally {
    fixture.cleanup();
  }
});

test("UTF-8 BOM JSON config files parse cleanly across jsonBom, MCP, plugins, productVersion, and P2P config", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-bom-"));
  const prevClaude = process.env.CODEX_HUB_CLAUDE_CONFIG;
  const prevCodex = process.env.CODEX_HUB_CODEX_CONFIG;
  try {
    assert.equal(stripUtf8Bom("\uFEFF{\"ok\":true}"), "{\"ok\":true}");
    assert.equal(stripUtf8Bom("{\"ok\":true}"), "{\"ok\":true}");
    assert.deepEqual(parseJsonStripBom("\uFEFF{\"a\":1}"), { a: 1 });
    assert.throws(() => parseJsonStripBom("\uFEFF\uFEFF{\"a\":1}"));

    const claudePath = path.join(tmp, ".claude.json");
    const codexPath = path.join(tmp, "config.toml");
    fs.writeFileSync(
      claudePath,
      `\uFEFF${JSON.stringify({ mcpServers: { demo: { command: "node", args: ["-v"] } } })}`,
      "utf8",
    );
    fs.writeFileSync(
      codexPath,
      `\uFEFF[mcp_servers.codexdemo]\ncommand = "node"\nargs = ["-v"]\n`,
      "utf8",
    );
    const claudeDoc = readClaudeJson(claudePath, 64 * 1024);
    assert.equal(claudeDoc.exists, true);
    assert.ok(claudeDoc.root.mcpServers);

    process.env.CODEX_HUB_CLAUDE_CONFIG = claudePath;
    process.env.CODEX_HUB_CODEX_CONFIG = codexPath;
    const listed = listMcpServers();
    assert.ok(listed.servers.some((srv) => srv.source === "claude" && srv.name === "demo"));
    assert.ok(listed.servers.some((srv) => srv.source === "codex" && srv.name === "codexdemo"));

    // Plugin manifest discovery + store conflict check with UTF-8 BOM plugin.json
    const dataDir = path.join(tmp, "data");
    const pluginDir = path.join(dataDir, "plugins", "bom-plugin");
    fs.mkdirSync(pluginDir, { recursive: true });
    const manifest = {
      schemaVersion: "sovrel-plugin-v1",
      id: "bom-plugin",
      version: "1.0.0",
      displayName: "BOM Plugin",
      description: "Loaded from UTF-8 BOM JSON.",
      entrySlot: "extensions",
      capabilities: ["readonly-panel"],
      panelSummary: "BOM safe.",
    };
    fs.writeFileSync(path.join(pluginDir, "plugin.json"), `\uFEFF${JSON.stringify(manifest)}`, "utf8");
    const discovered = discoverLocalPlugins({ dataDir });
    assert.equal(discovered.plugins.length, 1);
    assert.equal(discovered.plugins[0]!.id, "bom-plugin");

    // Store detects conflicting plugin id even when sibling plugin.json has a UTF-8 BOM
    const otherDir = path.join(dataDir, "plugins", "alt-dir");
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(
      path.join(otherDir, "plugin.json"),
      `\uFEFF${JSON.stringify({ ...manifest, id: "bom-dup" })}`,
      "utf8",
    );
    assert.throws(
      () => installLocalPlugin({ manifest: { ...manifest, id: "bom-dup" } }, { dataDir }),
      /already declared/i,
    );

    // productVersion + mobile P2P config
    const versionFile = path.join(tmp, "version.json");
    fs.writeFileSync(versionFile, `\uFEFF${JSON.stringify({ version: "0.1.74" })}`, "utf8");
    assert.equal(readProductVersionFile(versionFile), "0.1.74");

    const p2pCfg = loadGatewayP2pRuntimeConfigurationFromText(
      `\uFEFF${JSON.stringify({ v: 1, p2pPolicyRevision: 1, killGeneration: 0 })}`,
    );
    assert.equal(p2pCfg.productionPolicy.p2pPolicyRevision, 1);
  } finally {
    if (prevClaude === undefined) delete process.env.CODEX_HUB_CLAUDE_CONFIG;
    else process.env.CODEX_HUB_CLAUDE_CONFIG = prevClaude;
    if (prevCodex === undefined) delete process.env.CODEX_HUB_CODEX_CONFIG;
    else process.env.CODEX_HUB_CODEX_CONFIG = prevCodex;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
