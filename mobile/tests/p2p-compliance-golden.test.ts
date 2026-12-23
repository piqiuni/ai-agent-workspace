import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertNextSignalingSequence,
  assertSwitchAllowed,
  classifySignalingReplay,
  createP2pBindingMaterial,
  createSignalingPhaseBindingMaterial,
  deriveCommitTokenDigest,
  deriveP2pStages,
  evaluateQualityPair,
  parseAnswerDescription,
  parseCandidateEnvelope,
  parseCandidateTicket,
  parseLeaseReport,
  parseOfferDescription,
  parseP2pSessionSnapshot,
  parseQualityPolicy,
  parseQualityReport,
  parseSignalingEnvelope,
  parseTransportProfile,
  verifyCandidateEnvelope,
  verifyLeaseReport,
  verifySignalingEnvelope,
  type P2pBindingMaterial,
  type P2pContractError,
  type P2pSessionSnapshot,
  type SignalingPhaseBindingMaterial,
} from '@sovrel/p2p-transport';
import { createFinalBinding, createSignalingPhaseBinding } from '../src/transport/p2p';
import {
  GOLDEN_ANSWER,
  GOLDEN_COMPLIANCE,
  GOLDEN_OFFER,
  GOLDEN_TICKET,
  sha256Bytes,
  sha256Hex,
} from './p2p-test-fixtures';

type JsonRecord = Record<string, any>;

function clone<T>(value: T): T {
  return structuredClone(value);
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mergePatch(base: unknown, patch: unknown): unknown {
  if (!isRecord(patch)) return clone(patch);
  const output: JsonRecord = isRecord(base) ? clone(base) : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete output[key];
    else if (isRecord(value)) output[key] = mergePatch(output[key], value);
    else output[key] = clone(value);
  }
  return output;
}

function resolveReference(specification: JsonRecord): unknown {
  if (
    typeof specification.ref === 'string' &&
    Object.keys(specification).every((key) => key === 'ref' || key === 'patch')
  ) {
    const value = specification.ref
      .split('.')
      .reduce<unknown>((current, key) => {
        if (!isRecord(current)) throw new Error(`Invalid golden ref: ${specification.ref}`);
        return current[key];
      }, GOLDEN_COMPLIANCE);
    return specification.patch === undefined
      ? clone(value)
      : mergePatch(value, specification.patch);
  }
  return clone(specification);
}

const transportProfile = parseTransportProfile(GOLDEN_COMPLIANCE.base.transportProfile);
const phaseMaterial = createSignalingPhaseBindingMaterial(
  GOLDEN_TICKET,
  GOLDEN_OFFER,
  sha256Bytes,
);
const finalMaterial = createP2pBindingMaterial(
  GOLDEN_TICKET,
  GOLDEN_OFFER,
  GOLDEN_ANSWER,
  transportProfile,
  sha256Bytes,
);

function materialFor(stage: 'pre-answer' | 'final'): P2pBindingMaterial | SignalingPhaseBindingMaterial {
  return stage === 'final' ? finalMaterial : phaseMaterial;
}

function runVector(vector: JsonRecord): unknown {
  const input = resolveReference(vector.input);
  const context = vector.context ?? {};
  switch (vector.operation) {
    case 'parseCandidateTicket':
      return parseCandidateTicket(input);
    case 'parseSignalingEnvelope':
      return parseSignalingEnvelope(input);
    case 'verifySignalingEnvelope':
      return verifySignalingEnvelope(
        parseSignalingEnvelope(input),
        materialFor(context.material),
        GOLDEN_TICKET,
        sha256Bytes,
        context.now ?? 0,
        context.options ?? {},
      );
    case 'verifyCandidateEnvelope':
      return verifyCandidateEnvelope(
        parseCandidateEnvelope(input),
        materialFor(context.material ?? 'pre-answer'),
        GOLDEN_TICKET,
        sha256Bytes,
      );
    case 'classifySignalingReplay':
      return classifySignalingReplay(
        parseSignalingEnvelope(input),
        parseSignalingEnvelope(resolveReference(vector.input2)),
      );
    case 'assertNextSignalingSequence':
      return assertNextSignalingSequence(context.previousSeq, parseSignalingEnvelope(input));
    case 'parseLeaseReport':
      return parseLeaseReport(input);
    case 'verifyLeaseReport':
      return verifyLeaseReport(
        parseLeaseReport(input),
        GOLDEN_TICKET,
        finalMaterial,
        context.now ?? 0,
      );
    case 'evaluateQualityPair': {
      const pair = input as JsonRecord;
      return evaluateQualityPair(
        parseQualityPolicy(resolveReference(pair.policy)),
        parseQualityReport(resolveReference(pair.relay)),
        parseQualityReport(resolveReference(pair.direct)),
      );
    }
    case 'parseP2pSessionSnapshot':
      return parseP2pSessionSnapshot(input);
    case 'deriveP2pStages': {
      const snapshot = context.raw
        ? input as P2pSessionSnapshot
        : parseP2pSessionSnapshot(input);
      return deriveP2pStages(snapshot);
    }
    case 'assertSwitchAllowed':
      return assertSwitchAllowed(parseP2pSessionSnapshot(input));
    default:
      throw new Error(`Unknown golden operation: ${String(vector.operation)}`);
  }
}

test('mobile async binding helpers match every shared golden derived digest', async () => {
  assert.equal(GOLDEN_COMPLIANCE.version, 'p2p-compliance-golden-v1');
  const mobilePhase = await createSignalingPhaseBinding(
    GOLDEN_TICKET,
    GOLDEN_OFFER,
    async (bytes) => sha256Bytes(bytes),
  );
  const mobileFinal = await createFinalBinding(
    mobilePhase,
    GOLDEN_ANSWER,
    transportProfile,
    async (bytes) => sha256Bytes(bytes),
  );
  assert.equal(mobilePhase.stage, GOLDEN_COMPLIANCE.derived.stagePreAnswer);
  assert.equal(mobileFinal.stage, GOLDEN_COMPLIANCE.derived.stageFinal);
  assert.equal(mobileFinal.candidateTicketDigest, GOLDEN_COMPLIANCE.derived.candidateTicketDigest);
  assert.equal(mobileFinal.sessionScopeDigest, GOLDEN_COMPLIANCE.derived.sessionScopeDigest);
  assert.equal(mobileFinal.offerDigest, GOLDEN_COMPLIANCE.derived.offerDigest);
  assert.equal(
    mobileFinal.signalingBindingDigest,
    GOLDEN_COMPLIANCE.derived.signalingBindingDigest,
  );
  assert.equal(mobileFinal.answerDigest, GOLDEN_COMPLIANCE.derived.answerDigest);
  assert.equal(mobileFinal.transportProfileDigest, GOLDEN_COMPLIANCE.derived.transportProfileDigest);
  assert.equal(mobileFinal.p2pBindingDigest, GOLDEN_COMPLIANCE.derived.p2pBindingDigest);
  assert.equal(
    deriveCommitTokenDigest(
      {
        p2pSessionId: GOLDEN_TICKET.p2pSessionId,
        connectionEpoch: 3,
        routeGeneration: GOLDEN_TICKET.routeGeneration,
        p2pBindingDigest: mobileFinal.p2pBindingDigest,
        writeFenceGeneration: 7,
      },
      sha256Bytes,
    ),
    GOLDEN_COMPLIANCE.derived.commitTokenDigest,
  );
  assert.equal(sha256Hex(new Uint8Array()), sha256Hex(new Uint8Array()));
});

for (const vector of GOLDEN_COMPLIANCE.cases) {
  test(`shared compliance vector: ${String(vector.name)}`, () => {
    let result: unknown;
    let caught: unknown;
    try {
      result = runVector(vector);
    } catch (error) {
      caught = error;
    }
    if (vector.expected.ok) {
      if (caught !== undefined) throw caught;
      if (Object.hasOwn(vector.expected, 'result')) {
        assert.deepEqual(result, vector.expected.result);
      }
      return;
    }
    assert.ok(caught instanceof Error);
    assert.equal((caught as P2pContractError).code, vector.expected.code, String(vector.name));
  });
}
