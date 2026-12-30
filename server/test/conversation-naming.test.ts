import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUILTIN_NAMING_PRESETS,
  DEFAULT_NAMING_RULE,
  generateAutoConversationTitle,
  normalizeNamingRule,
  normalizeNamingSettings,
  resolveEffectiveNamingRule,
} from '../src/conversationNaming.js';

test('supports all 5 built-in presets and normalizes invalid fields safely', () => {
  assert.equal(BUILTIN_NAMING_PRESETS.length, 5);
  const ruleIds = BUILTIN_NAMING_PRESETS.map((p) => p.id);
  assert.deepEqual(ruleIds, [
    'concise-intent',
    'category-topic',
    'workspace-topic',
    'date-topic',
    'custom',
  ]);

  const normalized = normalizeNamingRule({
    preset: 'not-a-preset',
    maxLength: 999,
    enabled: 'yes',
    template: 'ignored-for-non-custom',
  });
  assert.equal(normalized.preset, 'concise-intent');
  assert.equal(normalized.maxLength, 80);
  assert.equal(normalized.enabled, true);

  const clampedLow = normalizeNamingRule({ maxLength: 4 });
  assert.equal(clampedLow.maxLength, 16);
});

test('generates titles for concise, category, workspace, date, and custom presets', () => {
  const now = new Date(2026, 11, 30, 12, 0, 0).getTime();

  const concise = generateAutoConversationTitle({
    prompt: '/goal 请帮我修复 WebView 滚动卡顿问题！',
    rule: normalizeNamingRule({ preset: 'concise-intent' }),
    now,
  });
  assert.equal(concise.matchedType, 'Goal');
  assert.equal(concise.title, '修复 WebView 滚动卡顿问题');

  const category = generateAutoConversationTitle({
    prompt: 'Please help me fix memory leak in daemon worker',
    rule: normalizeNamingRule({ preset: 'category-topic', maxLength: 60 }),
    now,
  });
  assert.equal(category.matchedType, 'Fix');
  assert.match(category.title, /^\[Fix\] fix memory leak in daemon worker$/i);

  const workspace = generateAutoConversationTitle({
    prompt: 'add ranked search endpoint',
    rule: normalizeNamingRule({ preset: 'workspace-topic', maxLength: 60 }),
    projectName: 'Sovrel',
    now,
  });
  assert.equal(workspace.title, 'Sovrel · add ranked search endpoint');

  const dated = generateAutoConversationTitle({
    prompt: 'review PR #704',
    rule: normalizeNamingRule({ preset: 'date-topic', maxLength: 60 }),
    now,
  });
  assert.equal(dated.title, '12-30 · review PR #704');

  const custom = generateAutoConversationTitle({
    prompt: 'optimize cache latency',
    rule: normalizeNamingRule({
      preset: 'custom',
      template: '[{provider}] {host} · {type}: {topic}',
      customPrompt: 'prefix: ★ ',
      maxLength: 72,
    }),
    hostName: 'prod-box',
    provider: 'codex',
    now,
  });
  assert.equal(custom.matchedType, 'Perf');
  assert.equal(custom.title, '★[CODEX] prod-box · Perf: optimize cache latency');
});

test('strips internal XML wrappers and applies uppercase/lowercase directives', () => {
  const result = generateAutoConversationTitle({
    prompt: '<environment_context>noise</environment_context>\nImplement Goal Banner',
    rule: normalizeNamingRule({
      preset: 'custom',
      template: '{topic}',
      customPrompt: 'uppercase',
    }),
  });
  assert.equal(result.title, 'IMPLEMENT GOAL BANNER');

  const lower = generateAutoConversationTitle({
    prompt: 'CHECK DOCS',
    rule: normalizeNamingRule({
      preset: 'custom',
      template: '{topic}',
      customPrompt: 'lowercase',
    }),
  });
  assert.equal(lower.title, 'check docs');
});

test('deduplicates against active sibling conversations using hint and sequence fallback', () => {
  const baseRule = normalizeNamingRule({
    preset: 'concise-intent',
    referenceActiveSessions: true,
    maxLength: 60,
  });

  const withHostHint = generateAutoConversationTitle({
    prompt: 'fix search ranking',
    rule: baseRule,
    hostName: 'dev-a',
    activeSiblingTitles: ['fix search ranking'],
  });
  assert.equal(withHostHint.deduplicated, true);
  assert.deepEqual(withHostHint.referencedActiveTitles, ['fix search ranking']);
  assert.match(withHostHint.title, /dev-a/);

  const withIssueAlreadyInTitle = generateAutoConversationTitle({
    prompt: 'fix search ranking #706',
    rule: baseRule,
    hostName: 'dev-a',
    activeSiblingTitles: ['fix search ranking #706'],
  });
  assert.equal(withIssueAlreadyInTitle.deduplicated, true);
  assert.match(withIssueAlreadyInTitle.title, /#2$/);

  const withSeq = generateAutoConversationTitle({
    prompt: 'fix search ranking',
    rule: normalizeNamingRule({
      preset: 'custom',
      template: '{topic} {seq}',
      referenceActiveSessions: true,
      maxLength: 60,
    }),
    hostName: '',
    activeSiblingTitles: ['fix search ranking'],
  });
  assert.equal(withSeq.deduplicated, true);
  assert.match(withSeq.title, /#2$/);

  const withoutRef = generateAutoConversationTitle({
    prompt: 'fix search ranking',
    rule: { ...baseRule, referenceActiveSessions: false },
    activeSiblingTitles: ['fix search ranking'],
  });
  assert.equal(withoutRef.deduplicated, false);
  assert.equal(withoutRef.title, 'fix search ranking');
});

test('resolves project override precedence over app global rule and preserves manual flag', () => {
  const settings = normalizeNamingSettings({
    app: { ...DEFAULT_NAMING_RULE, preset: 'concise-intent', preserveManualTitle: true },
    projects: {
      'proj-alpha': { preset: 'workspace-topic', preserveManualTitle: false },
    },
  });

  const fromProject = resolveEffectiveNamingRule(settings, 'proj-alpha');
  assert.equal(fromProject.ruleSource, 'project');
  assert.equal(fromProject.rule.preset, 'workspace-topic');
  assert.equal(fromProject.rule.preserveManualTitle, false);

  const fromApp = resolveEffectiveNamingRule(settings, 'proj-unknown');
  assert.equal(fromApp.ruleSource, 'app');
  assert.equal(fromApp.rule.preset, 'concise-intent');
  assert.equal(fromApp.rule.preserveManualTitle, true);
});
