import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PlanOkr } from '../src/views/plan/okr/PlanOkr';
import { measurementHistory, parseMetricValue, parseTaskReference, pendingKey, prepareMeasurement } from '../src/views/plan/okr/model';
import { setLocale } from '../src/i18n/store';
import { parseOkrDocument } from '../../server/src/pm/okr/parser';
import { appendEvidence } from '../../server/src/pm/okr/evidence';
import { configureHubClient, createHubClient } from '../src/lib/api/core';
import { pmOkrApi } from '../src/lib/api/pmOkr';

const text = `# 2027 Q1 OKR
domain: Quality
## O-1 Retrieval
### KR-1 Evaluate
- kind: count
- baseline: 0
- target: 10
- current: 0
- source: evaluation/baseline.csv
- dependsOn:
  - 'sovrel-ref:v1:["a","work-item","markdown","MD-001"]'
  - 'sovrel-ref:v1:["b","work-item","markdown","MD-001"]'
`;
const document = parseOkrDocument({ projectId: 'a', relativePath: 'docs/okr/q1.md', content: text });
test('canonical equal native refs retain project and tracker identities', () => {
  assert.deepEqual(parseTaskReference(document.objectives[0]!.keyResults[0]!.dependsOn[1]!),
    { projectId: 'b', tracker: 'markdown', ref: 'MD-001' });
  assert.equal(parseTaskReference('MD-001'), null);
  assert.equal(parseTaskReference('sovrel-ref:v1:["a","kr","markdown","MD-001"]'), null);
});
test('cross-project view preserves zero, unavailable references and empty projects in both locales', () => {
  for (const locale of ['en-US', 'zh-CN'] as const) {
    setLocale(locale);
    const props = { userId: 'user', projects: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }],
      initialViews: { a: { documents: [document], diagnostics: [] }, b: { documents: [], diagnostics: [] } } };
    const html = renderToStaticMarkup(React.createElement(PlanOkr, props));
    assert.match(html, /data-project-id="a"[^>]*data-tracker="markdown"[^>]*data-task-ref="MD-001"/);
    assert.match(html, /data-project-id="b"[^>]*data-tracker="markdown"[^>]*data-task-ref="MD-001"/);
    assert.match(html, /<dd>0/);
    assert.match(html, /Original source|原始来源/);
    assert.match(html, /evaluation\/baseline\.csv/);
    assert.equal(document.objectives[0]!.keyResults[0]!.evidence.length, 0);
    const revoked = renderToStaticMarkup(React.createElement(PlanOkr, { ...props, projects: [{ id: 'a', name: 'Alpha' }] }));
    assert.doesNotMatch(revoked, /data-project-id="b"|Beta/);
    assert.match(revoked, /Reference unavailable|引用不可访问/);
    const archived = renderToStaticMarkup(React.createElement(PlanOkr, { ...props,
      initialViews: { a: { documents: [{ ...document, archived: true }], diagnostics: [] } } }));
    assert.doesNotMatch(archived, /KR-1/);
    assert.match(archived, /Include archived cycles|包含归档周期/);
    const empty = renderToStaticMarkup(React.createElement(PlanOkr, { ...props, initialViews: {} }));
    assert.match(empty, /No objectives in this selection|当前筛选下没有目标/);
  }
});
test('project scan diagnostics stay visible and fence only the affected project', () => {
  setLocale('en-US');
  const projects = [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }];
  const empty = renderToStaticMarkup(React.createElement(PlanOkr, { userId: 'user', projects,
    initialViews: { a: { documents: [], diagnostics: ['unreadable:docs/okr/q1.md'] } } }));
  assert.match(empty, /Alpha: OKR scan is incomplete or invalid/);
  assert.doesNotMatch(empty, /No objectives in this selection/);
  const second = { ...document, projectId: 'b', objectives: document.objectives.map(objective => ({
    ...objective, keyResults: objective.keyResults.map(kr => ({ ...kr, projectId: 'b' })),
  })) };
  const duplicate = renderToStaticMarkup(React.createElement(PlanOkr, { userId: 'user', projects,
    initialViews: {
      a: { documents: [document, { ...document, path: 'docs/okr/duplicate.md' }],
        diagnostics: ['duplicate_kr_identity:2027-Q1:KR-1'] },
      b: { documents: [second], diagnostics: [] },
    } }));
  const buttons = [...duplicate.matchAll(/<button[^>]*>[\s\S]*?Record measurement<\/button>/g)].map(match => match[0]);
  assert.equal(buttons.length, 3);
  // SSR has no durable storage, so all writes stay fenced until the browser mounts.
  assert.equal(buttons.filter(button => /disabled=""/.test(button)).length, 3);
});
test('history folds file order, including correction and revocation, without treating null as zero', () => {
  const kr = document.objectives[0]!.keyResults[0]!;
  const first = prepareMeasurement(document, kr, { value: 0, source: 'run', note: '',
    eventId: 'e1', timestamp: '2027-02-01T00:00:00Z' });
  const updated = parseOkrDocument({ projectId: 'a', relativePath: document.path,
    content: appendEvidence(text, first.event).content });
  const correction = prepareMeasurement(updated, updated.objectives[0]!.keyResults[0]!, {
    value: 3, source: 'audit', note: 'corrected', eventId: 'e2', timestamp: '2027-01-01T00:00:00Z' });
  assert.equal(correction.event.action, 'correction');
  assert.equal(correction.event.supersedes, 'e1');
  const historyKr = { ...kr, evidence: [first.event, correction.event, {
    ...first.event, eventId: 'e3', action: 'revoke' as const, supersedes: 'e2', value: undefined,
  }] };
  assert.deepEqual(measurementHistory(historyKr).map(point => point.value), [0, 3, null]);
  assert.equal(correction.expectedDigest, updated.digest);
  assert.notEqual(pendingKey('user', document, kr), pendingKey('other', document, kr));
  assert.equal(parseMetricValue(''), undefined);
  assert.equal(parseMetricValue('Infinity'), undefined);
  assert.equal(parseMetricValue('null'), null);
  assert.equal(parseMetricValue('0'), 0);
});
test('client encodes project and preserves revision conflict without retrying the write', async () => {
  let calls = 0;
  configureHubClient(createHubClient({ fetcher: (async (url, init) => {
    calls++;
    assert.match(String(url), /projects\/a%2Fb\/pm\/okr\/evidence$/);
    assert.equal(JSON.parse(String(init?.body)).expectedDigest, 'old');
    return new Response(JSON.stringify({ error: 'changed', code: 'revision_conflict' }), { status: 409 });
  }) as typeof fetch }));
  try {
    await assert.rejects(pmOkrApi.append('a/b', { path: document.path, expectedDigest: 'old',
      event: prepareMeasurement(document, document.objectives[0]!.keyResults[0]!, {
        value: null, source: 'audit', note: '', eventId: 'id', timestamp: '2027-01-01T00:00:00Z',
      }).event }), /changed/);
    assert.equal(calls, 1);
  } finally { configureHubClient(createHubClient()); }
});
