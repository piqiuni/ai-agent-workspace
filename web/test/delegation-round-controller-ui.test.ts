import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import '../src/i18n/dialogCatalogs';
import {
  api,
  configureHubClient,
  createHubClient,
  type DelegationReview,
  type DelegationRoundAggregation,
  type DelegationRoundControllerSnapshot,
  type DelegationRoundControllerState,
} from '../src/lib/api';
import { translate } from '../src/i18n/store';
import {
  aggregationStatusTone,
  controllerStateTone,
  describeRoundController,
  isNonCompletedTerminalState,
  isTerminalControllerState,
  reinjectionStatusTone,
  shortDigest,
} from '../src/views/delegation/roundControllerModel';

Object.assign(globalThis, { React });
const { RoundControllerSection } = await import(
  '../src/views/delegation/RoundControllerSection'
);

type RecordedCall = {
  method: string;
  path: string;
  body: string | null;
};

function installMockClient(
  handler: (call: RecordedCall) => Response | Promise<Response>,
): RecordedCall[] {
  const calls: RecordedCall[] = [];
  configureHubClient(
    createHubClient({
      baseUrl: '/api',
      fetcher: async (input, init) => {
        const url = new URL(String(input), 'http://localhost');
        const call: RecordedCall = {
          method: (init?.method ?? 'GET').toUpperCase(),
          path: `${url.pathname}${url.search}`,
          body: typeof init?.body === 'string' ? init.body : null,
        };
        calls.push(call);
        return handler(call);
      },
    }),
  );
  return calls;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const tEn = (
  key: Parameters<typeof translate>[1],
  vars?: Record<string, string | number>,
) => translate('en-US', key, vars);

const tZh = (
  key: Parameters<typeof translate>[1],
  vars?: Record<string, string | number>,
) => translate('zh-CN', key, vars);

function makeController(
  overrides: Partial<DelegationRoundControllerSnapshot> = {},
): DelegationRoundControllerSnapshot {
  return {
    reviewId: 'review-1',
    state: 'idle',
    revision: 1,
    currentRound: 0,
    completedRounds: 0,
    dispatchesUsed: 0,
    tokensUsed: 1_200,
    budget: {
      maxRounds: 3,
      maxDispatches: 4,
      maxParallel: 2,
      maxTokens: 200_000,
      maxWallMs: 1_800_000,
    },
    activeExecutionIds: [],
    terminalReasonCode: null,
    terminalReason: null,
    lastAggregationDigest: null,
    lastAggregationStatus: null,
    reinjectedDigest: null,
    reinjectedAt: null,
    startedAt: null,
    endedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeAggregation(
  overrides: Partial<DelegationRoundAggregation> = {},
): DelegationRoundAggregation {
  return {
    reviewId: 'review-1',
    status: 'complete',
    digest: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    generatedAt: 1_700_000_010_000,
    boundedBytes: 184,
    truncated: false,
    summaryText:
      'Delegation Review Aggregation (review-1)\nStatus: complete (2/2 authorized summaries)\n\n[Plan plan-a | Round 1]\nUpdated API client safely.',
    includedPlanIds: ['plan-a', 'plan-b'],
    incompletePlanIds: [],
    incompleteReasons: {},
    sourceHostId: 'host-main-1',
    sourceSessionId: 'session-main-1',
    plans: [],
    reinjection: {
      status: 'not_requested',
      sourceHostId: 'host-main-1',
      sourceSessionId: 'session-main-1',
      clientMessageId: null,
      ackMode: null,
      turnId: null,
      errorCode: null,
      error: null,
      attemptedAt: null,
    },
    ...overrides,
  };
}

function makeReview(
  overrides: Partial<DelegationReview> = {},
): DelegationReview {
  return {
    id: 'review-1',
    status: 'confirmed',
    planIds: ['plan-a', 'plan-b'],
    rounds: {
      limit: 3,
      completed: 0,
      execution: 'idle',
    },
    aggregation: {
      mode: 'main-agent',
      agentId: 'agent-main',
      agentName: 'Main Planner',
      summaryStatus: 'not_generated',
    },
    confirmation: {
      required: true,
      state: 'confirmed',
      confirmedAt: 1_700_000_000_000,
      canceledAt: null,
    },
    graph: {
      computedAt: 1_700_000_000_000,
      nodes: [],
      edges: [],
      unresolvedPlanIds: [],
      counts: {
        blocked_by_dependencies: 0,
        ready: 2,
        active: 0,
        terminal: 0,
      },
    },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

test('HubClient calls all 4 round controller endpoints with explicit payloads', async () => {
  const controller = makeController({ state: 'observing', currentRound: 1, dispatchesUsed: 1 });
  const aggregation = makeAggregation();
  const review = makeReview({ controller });

  const calls = installMockClient((call) => {
    if (call.path.endsWith('/controller')) {
      return jsonResponse({ review, controller, aggregation });
    }
    if (call.path.endsWith('/controller/advance')) {
      return jsonResponse({
        review,
        controller,
        dispatched: [{ ok: true, planId: 'plan-a', executionId: 'exec-1', state: 'running' }],
        skipped: [],
      });
    }
    if (call.path.endsWith('/controller/cancel')) {
      return jsonResponse({
        review,
        controller: makeController({ state: 'canceled', terminalReasonCode: 'user_canceled' }),
      });
    }
    return jsonResponse({ review, controller, aggregation });
  });

  try {
    const inspected = await api.delegationReviewController('review/1');
    assert.equal(inspected.controller.state, 'observing');
    assert.equal(inspected.aggregation.status, 'complete');

    const advanced = await api.advanceDelegationReviewController('review/1', {
      confirm: true,
      budget: { maxParallel: 1 },
    });
    assert.equal(advanced.dispatched.length, 1);

    const canceled = await api.cancelDelegationReviewController('review/1');
    assert.equal(canceled.controller.state, 'canceled');

    const generated = await api.aggregateDelegationReviewController('review/1', {
      reinject: false,
    });
    assert.equal(generated.aggregation.reinjection.status, 'not_requested');

    await api.aggregateDelegationReviewController('review/1', { reinject: true });

    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.path}`),
      [
        'GET /api/delegation-reviews/review%2F1/controller',
        'POST /api/delegation-reviews/review%2F1/controller/advance',
        'POST /api/delegation-reviews/review%2F1/controller/cancel',
        'POST /api/delegation-reviews/review%2F1/controller/aggregate',
        'POST /api/delegation-reviews/review%2F1/controller/aggregate',
      ],
    );
    assert.deepEqual(JSON.parse(calls[1]?.body ?? '{}'), {
      confirm: true,
      budget: { maxParallel: 1 },
    });
    assert.deepEqual(JSON.parse(calls[2]?.body ?? '{}'), {});
    assert.deepEqual(JSON.parse(calls[3]?.body ?? '{}'), { reinject: false });
    assert.deepEqual(JSON.parse(calls[4]?.body ?? '{}'), { reinject: true });
  } finally {
    configureHubClient(createHubClient());
  }
});

test('advance and cancel guards enforce review confirmation and terminal state boundaries', () => {
  const confirmed = makeReview({ status: 'confirmed' });
  const pending = makeReview({ status: 'pending_confirmation' });
  const canceledReview = makeReview({ status: 'canceled' });

  const idleView = describeRoundController(confirmed, makeController({ state: 'idle' }), null);
  assert.equal(idleView.canAdvance, true);
  assert.equal(idleView.canCancel, true);
  assert.equal(idleView.canAggregate, true);
  assert.equal(idleView.canReinject, false);

  const observingView = describeRoundController(
    confirmed,
    makeController({ state: 'observing' }),
    null,
  );
  assert.equal(observingView.canAdvance, true);
  assert.equal(observingView.canCancel, true);

  const advancingView = describeRoundController(
    confirmed,
    makeController({ state: 'advancing' }),
    null,
  );
  assert.equal(advancingView.canAdvance, false);
  assert.equal(advancingView.canCancel, true);

  const pendingView = describeRoundController(pending, makeController({ state: 'idle' }), null);
  assert.equal(pendingView.canAdvance, false);
  assert.equal(pendingView.canCancel, true);

  const canceledReviewIdle = describeRoundController(
    canceledReview,
    makeController({ state: 'idle' }),
    null,
  );
  assert.equal(canceledReviewIdle.canAdvance, false);
  assert.equal(canceledReviewIdle.canCancel, false);

  const busyView = describeRoundController(
    confirmed,
    makeController({ state: 'idle' }),
    makeAggregation(),
    true,
  );
  assert.equal(busyView.canAdvance, false);
  assert.equal(busyView.canCancel, false);
  assert.equal(busyView.canAggregate, false);
  assert.equal(busyView.canReinject, false);

  const terminalStates: DelegationRoundControllerState[] = [
    'completed',
    'blocked',
    'budget_exhausted',
    'canceled',
    'disconnected',
    'outcome_unknown',
  ];
  for (const state of terminalStates) {
    assert.equal(isTerminalControllerState(state), true, state);
    const view = describeRoundController(confirmed, makeController({ state }), null);
    assert.equal(view.canAdvance, false, `${state} must disable advance`);
    assert.equal(view.canCancel, false, `${state} must disable cancel`);
    assert.equal(view.canAggregate, true, `${state} still permits read-safe summary generation`);
  }
});

test('non-completed states never map to completed or ok tones (ADR 0017/0019/0022)', () => {
  assert.equal(controllerStateTone('completed'), 'ok');
  assert.equal(isNonCompletedTerminalState('completed'), false);

  const nonCompletedTerminals: DelegationRoundControllerState[] = [
    'blocked',
    'budget_exhausted',
    'canceled',
    'disconnected',
    'outcome_unknown',
  ];
  for (const state of nonCompletedTerminals) {
    assert.equal(isNonCompletedTerminalState(state), true, state);
    assert.notEqual(controllerStateTone(state), 'ok', `${state} must never get ok tone`);
    const view = describeRoundController(makeReview(), makeController({ state }), null);
    assert.equal(view.isCompleted, false, state);
    assert.equal(view.isNonCompletedTerminal, true, state);
  }

  assert.equal(aggregationStatusTone('complete'), 'ok');
  assert.notEqual(aggregationStatusTone('partial_blocked'), 'ok');
  assert.notEqual(aggregationStatusTone('incomplete'), 'ok');
  assert.notEqual(aggregationStatusTone('blocked'), 'ok');

  assert.equal(reinjectionStatusTone('injected'), 'ok');
  assert.equal(reinjectionStatusTone('duplicate'), 'accent');
  assert.equal(reinjectionStatusTone('outcome_unknown'), 'warn');
  assert.equal(reinjectionStatusTone('blocked'), 'bad');
  assert.equal(shortDigest('sha256:0123456789abcdef9999'), 'sha256:0123456789ab');
});

test('reinject guard requires valid summary, single authorized source session, and non-unknown outcome', () => {
  const review = makeReview();
  const controller = makeController({ state: 'completed' });

  const valid = describeRoundController(review, controller, makeAggregation());
  assert.equal(valid.canReinject, true);

  const crossSession = describeRoundController(
    review,
    controller,
    makeAggregation({
      status: 'partial_blocked',
      sourceHostId: null,
      sourceSessionId: null,
      incompletePlanIds: ['plan-b'],
      incompleteReasons: { 'plan-b': 'cross_session_blocked' },
    }),
  );
  assert.equal(crossSession.canReinject, false);
  assert.deepEqual(crossSession.incompleteItems, [
    { planId: 'plan-b', reason: 'cross_session_blocked' },
  ]);

  const blockedAgg = describeRoundController(
    review,
    controller,
    makeAggregation({
      status: 'blocked',
      includedPlanIds: [],
      incompletePlanIds: ['plan-a', 'plan-b'],
      incompleteReasons: { 'plan-a': 'worker_failed', 'plan-b': 'worker_canceled' },
    }),
  );
  assert.equal(blockedAgg.canReinject, false);

  const unknownReinject = describeRoundController(
    review,
    controller,
    makeAggregation({
      reinjection: {
        status: 'outcome_unknown',
        sourceHostId: 'host-main-1',
        sourceSessionId: 'session-main-1',
        clientMessageId: 'msg-1',
        ackMode: null,
        turnId: null,
        errorCode: 'reinject_outcome_unknown',
        error: 'did not confirm',
        attemptedAt: 1_700_000_020_000,
      },
    }),
  );
  assert.equal(unknownReinject.canReinject, false);
  assert.equal(unknownReinject.hasReinjectionReceipt, true);
});

test('RoundControllerSection renders empty for null review and displays bilingual non-completed warnings', () => {
  const emptyMarkup = renderToStaticMarkup(
    createElement(RoundControllerSection, { review: null, t: tEn }),
  );
  assert.equal(emptyMarkup, '');

  const review = makeReview();
  const unknownController = makeController({
    state: 'outcome_unknown',
    currentRound: 2,
    completedRounds: 1,
    dispatchesUsed: 2,
    terminalReasonCode: 'plan_outcome_unknown',
    terminalReason: 'plan plan-b reached outcome_unknown and cannot be replayed',
  });
  const partialAgg = makeAggregation({
    status: 'partial_blocked',
    includedPlanIds: ['plan-a'],
    incompletePlanIds: ['plan-b'],
    incompleteReasons: { 'plan-b': 'worker_outcome_unknown' },
    sourceHostId: null,
    sourceSessionId: null,
    truncated: true,
  });

  const enMarkup = renderToStaticMarkup(
    createElement(RoundControllerSection, {
      review,
      t: tEn,
      initialController: unknownController,
      initialAggregation: partialAgg,
    }),
  );
  assert.match(enMarkup, /Round controller/);
  assert.match(enMarkup, /outcome_unknown/);
  assert.match(enMarkup, /2 \/ 4/);
  assert.match(enMarkup, /plan_outcome_unknown/);
  assert.match(enMarkup, /worker_outcome_unknown/);
  assert.match(enMarkup, /Truncated to 8 KiB bound/);
  assert.match(enMarkup, /not completed and cannot be replayed/);
  assert.doesNotMatch(enMarkup, /chip--ok/);
  assert.match(enMarkup, /data-action="controller-advance" disabled=""/);
  assert.match(enMarkup, /data-action="controller-cancel" disabled=""/);
  assert.match(enMarkup, /data-action="controller-reinject" disabled=""/);

  const zhMarkup = renderToStaticMarkup(
    createElement(RoundControllerSection, {
      review,
      t: tZh,
      initialController: unknownController,
      initialAggregation: partialAgg,
    }),
  );
  assert.match(zhMarkup, /轮次控制器/);
  assert.match(zhMarkup, /结果未知（禁止重放）/);
  assert.match(zhMarkup, /未完成或被排除方案/);
  assert.match(zhMarkup, /不代表完成/);

  const buttonMatches = [
    ...enMarkup.matchAll(/<button[^>]*>(.*?)<\/button>/g),
    ...zhMarkup.matchAll(/<button[^>]*>(.*?)<\/button>/g),
  ].map((match) => match[1]);
  assert.equal(buttonMatches.length, 8);
  for (const label of buttonMatches) {
    assert.doesNotMatch(
      label,
      /(merge|apply|retry|push|合并|应用|重试|推送)/i,
      `forbidden action label: ${label}`,
    );
  }
});

test('RoundControllerSection renders authorized summary and idempotent reinjection receipt', () => {
  const digest =
    'sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
  const controller = makeController({
    state: 'completed',
    currentRound: 2,
    completedRounds: 2,
    dispatchesUsed: 2,
    reinjectedDigest: digest,
    reinjectedAt: 1_700_000_050_000,
  });
  const aggregation = makeAggregation({
    status: 'complete',
    digest,
    reinjection: {
      status: 'duplicate',
      sourceHostId: 'host-main-1',
      sourceSessionId: 'session-main-1',
      clientMessageId: 'msg-idempotent-001',
      ackMode: 'queue',
      turnId: 'turn-987654321',
      errorCode: null,
      error: null,
      attemptedAt: 1_700_000_050_000,
    },
  });

  const markup = renderToStaticMarkup(
    createElement(RoundControllerSection, {
      review: makeReview({ controller }),
      t: tEn,
      initialController: controller,
      initialAggregation: aggregation,
    }),
  );

  assert.match(markup, /chip--ok">completed</);
  assert.match(markup, /Source session reinjection receipt/);
  assert.match(markup, /duplicate/);
  assert.match(markup, /Already injected \(idempotent\)/);
  assert.match(markup, /msg-idempote/);
  assert.match(markup, /queue/);
  assert.match(markup, /turn-9876543/);
  assert.match(markup, /sha256:abcdef012345/);
  assert.doesNotMatch(markup, /data-action="controller-reinject" disabled=""/);
});

test('14-delegation.css uses only theme CSS variables with zero hex or rgb literals', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const css = readFileSync(
    join(here, '..', 'src', 'styles', 'components', '14-delegation.css'),
    'utf8',
  );
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, 'no hex color literals allowed');
  assert.doesNotMatch(css, /\brgba?\s*\(/i, 'no rgb/rgba color literals allowed');
});
