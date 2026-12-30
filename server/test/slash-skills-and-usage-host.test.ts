import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createUser, insertHost } from '../src/db.js';
import { buildUsageOverview } from '../src/usage/aggregation.js';
import { upsertUsageLedgerAndQuotas } from '../src/usage/store.js';
import { collectHostSlashCommands } from '../src/slashCommands.js';

test('v0.1.92: buildUsageOverview includes byHost sorted by totalTokens desc', () => {
  const user = createUser({
    id: `u-usage-${Date.now()}`,
    username: `usage-byhost-${Date.now()}`,
    passwordHash: 'hash',
    role: 'member',
  });
  const h1 = insertHost(user.id, `h1-${Date.now()}`, { name: 'win-box', kind: 'local', enabled: true });
  const h2 = insertHost(user.id, `h2-${Date.now()}`, { name: 'gpu-box', kind: 'ssh', host: 'example.com', user: 'dev', port: 22, enabled: true });
  const now = Date.now();
  upsertUsageLedgerAndQuotas(
    user.id,
    [
      {
        hostId: h1.id,
        hostName: 'win-box',
        provider: 'codex',
        sessionId: 's-1',
        title: 'First',
        workspacePath: '/work/a',
        model: 'gpt-6.3-astra',
        models: ['gpt-6.3-astra'],
        turnCount: 2,
        inputTokens: 100,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 50,
        reasoningTokens: 0,
        totalTokens: 150,
        nativeCostUsd: null,
        estimatedCostUsd: 0.1,
        costSource: 'estimated',
        startedAt: now - 1000,
        lastActivityAt: now,
        syncedAt: now,
      },
      {
        hostId: h2.id,
        hostName: 'gpu-box',
        provider: 'agy',
        sessionId: 's-2',
        title: 'Second',
        workspacePath: '/work/b',
        model: 'gemini-4-neon',
        models: ['gemini-4-neon'],
        turnCount: 4,
        inputTokens: 500,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 300,
        reasoningTokens: 0,
        totalTokens: 800,
        nativeCostUsd: null,
        estimatedCostUsd: 0.5,
        costSource: 'estimated',
        startedAt: now - 2000,
        lastActivityAt: now,
        syncedAt: now,
      },
    ],
    [],
    now,
  );

  const overview = buildUsageOverview(user.id, { range: 'today' }, now);
  assert.ok(Array.isArray(overview.byHost));
  assert.equal(overview.byHost.length, 2);
  assert.equal(overview.byHost[0]?.hostId, h2.id);
  assert.equal(overview.byHost[0]?.hostName, 'gpu-box');
  assert.equal(overview.byHost[0]?.totalTokens, 800);
  assert.equal(overview.byHost[1]?.hostId, h1.id);
  assert.equal(overview.byHost[1]?.totalTokens, 150);
});

test('v0.1.92: collectHostSlashCommands discovers symlinked & builtin AGY skills read-only', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sovrel-skills-home-'));
  const prevHome = process.env.CODEX_HUB_SKILLS_HOME;
  process.env.CODEX_HUB_SKILLS_HOME = tmpHome;
  try {
    const agentsSkill = path.join(tmpHome, '.agents', 'skills', 'demo-linked');
    fs.mkdirSync(agentsSkill, { recursive: true });
    fs.writeFileSync(
      path.join(agentsSkill, 'SKILL.md'),
      '---\nname: demo-linked\ndescription: Linked skill test\n---\nBody\n',
      'utf8',
    );
    const claudeSkills = path.join(tmpHome, '.claude', 'skills');
    fs.mkdirSync(claudeSkills, { recursive: true });
    try {
      fs.symlinkSync(agentsSkill, path.join(claudeSkills, 'demo-linked'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      /* if symlinks are unsupported, copy dir check still covers builtin */
    }
    const builtinSkill = path.join(tmpHome, '.gemini', 'antigravity-cli', 'builtin', 'skills', 'agy-helper');
    fs.mkdirSync(builtinSkill, { recursive: true });
    fs.writeFileSync(
      path.join(builtinSkill, 'SKILL.md'),
      '---\nname: agy-helper\ndescription: Builtin AGY skill\n---\nBody\n',
      'utf8',
    );

    const user = createUser({
      id: `u-slash-${Date.now()}`,
      username: `slash-skills-${Date.now()}`,
      passwordHash: 'hash',
      role: 'member',
    });
    const host = insertHost(user.id, `local-skills-${Date.now()}`, { name: 'local-skills', kind: 'local', enabled: true });
    const res = await collectHostSlashCommands({ userId: user.id, host, provider: 'agy' });
    const skillIds = new Set(res.skills.map((s) => s.id));
    assert.ok(skillIds.has('demo-linked'), 'expected demo-linked skill');
    assert.ok(skillIds.has('agy-helper'), 'expected builtin AGY skill');
  } finally {
    if (prevHome === undefined) delete process.env.CODEX_HUB_SKILLS_HOME;
    else process.env.CODEX_HUB_SKILLS_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
