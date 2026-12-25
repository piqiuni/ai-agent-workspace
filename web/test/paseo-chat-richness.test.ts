import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

const { resolveSandboxFileLink, isSandboxSchemeUrl } = await import(
  '../src/lib/sandboxLinks.js'
);
const {
  tokenizeInlineMath,
  renderSafeMathToMathML,
  containsUnsafeMarkup,
} = await import('../src/lib/mathRender.js');
const { MathFormula } = await import('../src/components/MathFormula.js');
const { reconcileAcpConfigAfterModelSwitch, hasValidAcpThinkingOption } = await import(
  '../src/lib/acpModelThinking.js'
);
const { summarizeWorkspaceStatus } = await import('../src/lib/projectGroups.js');
const { WorkspaceTabBar } = await import('../src/components/WorkspaceTabBar.js');
const { localPathOf } = await import('../src/lib/markdown.js');

test('resolveSandboxFileLink handles workspace files and blocks traversal / secrets / authority injection', () => {
  assert.equal(isSandboxSchemeUrl('sandbox:/src/app.ts'), true);
  assert.equal(isSandboxSchemeUrl('https://example.com'), false);

  const rel = resolveSandboxFileLink('sandbox:/src/app.ts#L12-L24', '/repo/project');
  assert.deepEqual(rel, {
    path: '/repo/project/src/app.ts',
    relative: false,
    displayLabel: 'app.ts',
    lineStart: 12,
    lineEnd: 24,
    mode: 'readonly-preview',
    fromSandboxScheme: true,
  });

  const wsPrefix = resolveSandboxFileLink('sandbox:/workspace/README.md', '/repo/project');
  assert.equal(wsPrefix?.path, '/repo/project/README.md');
  assert.equal(wsPrefix?.displayLabel, 'README.md');

  const unrooted = resolveSandboxFileLink('sandbox:/docs/spec.md#L5');
  assert.equal(unrooted?.path, 'docs/spec.md');
  assert.equal(unrooted?.relative, true);
  assert.equal(unrooted?.lineStart, 5);

  const absContained = resolveSandboxFileLink('sandbox:/repo/project/lib/util.ts', '/repo/project');
  assert.equal(absContained?.path, '/repo/project/lib/util.ts');

  const winTripleSlash = resolveSandboxFileLink(
    'sandbox:///C:/Projects/demo/dual_cam_rgbd_compare.png#L12',
    'C:/Projects/demo',
  );
  assert.equal(winTripleSlash?.path, 'C:/Projects/demo/dual_cam_rgbd_compare.png');
  assert.equal(winTripleSlash?.lineStart, 12);

  const siblingPrefixEscape = resolveSandboxFileLink('sandbox:/repo/project-evil/secret.ts', '/repo/project');
  assert.equal(siblingPrefixEscape, null);

  assert.equal(resolveSandboxFileLink('sandbox:/../../etc/passwd', '/repo/project'), null);
  assert.equal(resolveSandboxFileLink('sandbox:/%2e%2e/%2e%2e/etc/passwd', '/repo/project'), null);
  assert.equal(resolveSandboxFileLink('sandbox:/%252e%252e/secret.key', '/repo/project'), null);
  assert.equal(resolveSandboxFileLink('sandbox://evil.example/a.ts', '/repo/project'), null);
  assert.equal(resolveSandboxFileLink('sandbox:////evil.example/share/a.ts', '/repo/project'), null);
  assert.equal(resolveSandboxFileLink('sandbox:/%2f/evil.example/a.ts', '/repo/project'), null);
  assert.equal(resolveSandboxFileLink('sandbox:/src/.env', '/repo/project'), null);
  assert.equal(resolveSandboxFileLink('sandbox:/src/id_rsa', '/repo/project'), null);
  assert.equal(resolveSandboxFileLink('sandbox:/C:/Windows/System32/config', 'C:/repo'), null);
  assert.equal(resolveSandboxFileLink('sandbox:/src/a.ts\0.png', '/repo/project'), null);
  assert.equal(localPathOf('sandbox:/../../etc/passwd', '/repo/project'), null);
  assert.equal(localPathOf('sandbox:/src/index.ts', '/repo/project'), '/repo/project/src/index.ts');
});

test('mathRender safely parses inline/display LaTeX, rejects XSS, and ignores currency/numeric literals', () => {
  const numericOnly = tokenizeInlineMath('Latency was $0.931$ and cost ~$500 or $100 to $200.');
  assert.equal(numericOnly.filter((seg) => seg.kind === 'math').length, 0);
  assert.equal(numericOnly[0]?.kind, 'text');

  const escaped = tokenizeInlineMath('Price is \\$x$ literal.');
  assert.equal(escaped.filter((seg) => seg.kind === 'math').length, 0);

  const inline = tokenizeInlineMath('Complexity is $O(n \\log n)$ and $E = mc^2$.');
  const mathParts = inline.filter((seg) => seg.kind === 'math');
  assert.equal(mathParts.length, 2);
  assert.equal(mathParts[0]?.tex, 'O(n \\log n)');
  assert.equal(mathParts[1]?.tex, 'E = mc^2');

  const display = tokenizeInlineMath('Before $$\\frac{a+b}{\\sqrt{c}}$$ after');
  assert.equal(display.length, 3);
  assert.equal(display[1]?.kind, 'math');
  assert.equal(display[1]?.display, true);

  const mathml = renderSafeMathToMathML('\\frac{a}{b} + \\alpha^2', true);
  assert.match(mathml, /^<math display="block">/);
  assert.match(mathml, /<mfrac>/);
  assert.match(mathml, /<msup>/);
  assert.match(mathml, /α/);

  const xssAttempt = '<script>alert(1)</script>';
  assert.equal(containsUnsafeMarkup(xssAttempt), true);
  const safeXss = renderSafeMathToMathML(xssAttempt);
  assert.doesNotMatch(safeXss, /<script>/i);
  assert.match(safeXss, /&lt;script&gt;/);

  const hrefInject = renderSafeMathToMathML('\\href{javascript:alert(1)}{click}');
  assert.doesNotMatch(hrefInject, /href=/i);
  assert.doesNotMatch(hrefInject, /<a\b/i);

  const rendered = renderToStaticMarkup(createElement(MathFormula, { tex: 'x^2 + y^2', display: false }));
  assert.match(rendered, /<math display="inline"/);
  assert.match(rendered, /<msup>/);

  const literalFallback = renderToStaticMarkup(createElement(MathFormula, { tex: '<img onerror=alert(1)>' }));
  assert.doesNotMatch(literalFallback, /<img\b/i);
  assert.match(literalFallback, /md-math--literal/);
});

test('reconcileAcpConfigAfterModelSwitch clears stale thinking-level metadata', () => {
  const prev = [
    {
      id: 'model',
      name: 'Model',
      description: null,
      category: 'model',
      type: 'select' as const,
      currentValue: 'model-a',
      options: [
        { value: 'model-a', name: 'Model A', description: null },
        { value: 'model-b', name: 'Model B', description: null },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking',
      description: null,
      category: 'thought_level',
      type: 'select' as const,
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low', description: null },
        { value: 'high', name: 'High', description: null },
      ],
    },
  ];
  const next = [
    { ...prev[0]!, currentValue: 'model-b' },
    {
      ...prev[1]!,
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low', description: null },
      ],
    },
  ];
  const res = reconcileAcpConfigAfterModelSwitch(prev, next, 'model', 'model-b');
  assert.equal(res.thinkingReset, true);
  assert.equal(res.configOptions[1]?.currentValue, '');
  assert.equal(hasValidAcpThinkingOption(res.configOptions), false);

  const dropped = reconcileAcpConfigAfterModelSwitch(
    prev,
    [{ ...prev[0]!, currentValue: 'model-b' }, { ...prev[1]!, options: [] }],
    'model',
    'model-b',
  );
  assert.equal(dropped.thinkingReset, true);
  assert.equal(dropped.configOptions.length, 1);
});

test('Waiting count and quiet heartbeat propagate to workspace summary and WorkspaceTabBar', () => {
  const summary = summarizeWorkspaceStatus('host-1', [
    {
      id: 's-wait',
      title: 'Waiting task',
      cwd: '/repo',
      nativeProjectId: null,
      projectId: null,
      source: 'codex',
      updatedAt: 1000,
      createdAt: 900,
      status: 'waiting',
      model: null,
      reasoningEffort: null,
      preview: null,
      liveOwner: 'hub',
      ownership: 'hub-owned',
      waitingCount: 3,
      heartbeatActive: true,
    },
  ]);
  assert.equal(summary.waitingCount, 3);
  assert.equal(summary.heartbeatActive, true);

  const tabHtml = renderToStaticMarkup(
    createElement(WorkspaceTabBar, {
      items: [
        {
          id: 'tab-1',
          kind: 'agent',
          title: 'Subagent runner',
          running: true,
          approval: false,
          dormant: false,
          waitingCount: 2,
          heartbeatActive: true,
        },
      ],
      activeId: 'tab-1',
      compact: false,
      onSelect: () => {},
      onClose: () => {},
      onNewSession: () => {},
      onOpenTerminal: () => {},
    }),
  );
  assert.match(tabHtml, /workspace-tab__waiting/);
  assert.match(tabHtml, /paseo-heartbeat-dot/);
});
