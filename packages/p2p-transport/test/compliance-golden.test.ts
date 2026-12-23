import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  P2pContractError,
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
} from "../src/index.js";
import type {
  P2pBindingMaterial,
  P2pSessionSnapshot,
  SignalingPhaseBindingMaterial,
} from "../src/index.js";
import { sha256 } from "./fixtures.js";

type JsonRecord = Record<string, unknown>;

interface InputReference {
  readonly ref: string;
  readonly patch?: JsonRecord;
}

interface ComplianceCase {
  readonly name: string;
  readonly operation: string;
  readonly input: InputReference | JsonRecord;
  readonly input2?: InputReference | JsonRecord;
  readonly context?: {
    readonly material?: "pre-answer" | "final";
    readonly now?: number;
    readonly raw?: boolean;
    readonly previousSeq?: number;
    readonly options?: JsonRecord;
  };
  readonly expected: {
    readonly ok: boolean;
    readonly code?: P2pContractError["code"];
    readonly result?: unknown;
  };
}

interface ComplianceDocument {
  readonly version: string;
  readonly patchSemantics: string;
  readonly derived: Readonly<Record<string, string>>;
  readonly base: JsonRecord;
  readonly cases: readonly ComplianceCase[];
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function mergePatch(base: unknown, patch: unknown): unknown {
  if (!isRecord(patch)) return clone(patch);
  const output: JsonRecord = isRecord(base) ? clone(base) : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete output[key];
    } else if (isRecord(value)) {
      output[key] = mergePatch(output[key], value);
    } else {
      output[key] = clone(value);
    }
  }
  return output;
}

const document = JSON.parse(
  readFileSync(new URL("./golden/p2p-compliance-v1.json", import.meta.url), "utf8"),
) as ComplianceDocument;

const ticket = parseCandidateTicket(document.base.ticket);
const offer = parseOfferDescription(document.base.offer);
const answer = parseAnswerDescription(document.base.answer);
const transportProfile = parseTransportProfile(document.base.transportProfile);
const phaseMaterial = createSignalingPhaseBindingMaterial(ticket, offer, sha256);
const finalMaterial = createP2pBindingMaterial(
  ticket,
  offer,
  answer,
  transportProfile,
  sha256,
);

function resolveReference(specification: InputReference | JsonRecord): unknown {
  if (
    isRecord(specification) &&
    typeof specification.ref === "string" &&
    Object.keys(specification).every((key) => key === "ref" || key === "patch")
  ) {
    const value = specification.ref
      .split(".")
      .reduce<unknown>((current, key) => {
        if (!isRecord(current)) throw new Error(`Invalid golden ref: ${specification.ref}`);
        return current[key];
      }, document);
    return specification.patch === undefined
      ? clone(value)
      : mergePatch(value, specification.patch);
  }
  return clone(specification);
}

function materialFor(stage: "pre-answer" | "final"): P2pBindingMaterial | SignalingPhaseBindingMaterial {
  return stage === "final" ? finalMaterial : phaseMaterial;
}

function runVector(vector: ComplianceCase): unknown {
  const input = resolveReference(vector.input);
  const context = vector.context ?? {};
  switch (vector.operation) {
    case "parseCandidateTicket":
      return parseCandidateTicket(input);
    case "parseSignalingEnvelope":
      return parseSignalingEnvelope(input);
    case "verifySignalingEnvelope": {
      assert.ok(
        context.material === "pre-answer" || context.material === "final",
        "verifySignalingEnvelope vectors require an explicit material stage",
      );
      return verifySignalingEnvelope(
        parseSignalingEnvelope(input),
        materialFor(context.material),
        ticket,
        sha256,
        context.now ?? 0,
        context.options ?? {},
      );
    }
    case "verifyCandidateEnvelope":
      return verifyCandidateEnvelope(
        parseCandidateEnvelope(input),
        materialFor(context.material ?? "pre-answer"),
        ticket,
        sha256,
      );
    case "classifySignalingReplay":
      return classifySignalingReplay(
        parseSignalingEnvelope(input),
        parseSignalingEnvelope(resolveReference(vector.input2 ?? {})),
      );
    case "assertNextSignalingSequence":
      return assertNextSignalingSequence(
        context.previousSeq,
        parseSignalingEnvelope(input),
      );
    case "parseLeaseReport":
      return parseLeaseReport(input);
    case "verifyLeaseReport":
      return verifyLeaseReport(
        parseLeaseReport(input),
        ticket,
        finalMaterial,
        context.now ?? 0,
      );
    case "evaluateQualityPair": {
      const inputs = input as {
        readonly policy: InputReference;
        readonly relay: InputReference;
        readonly direct: InputReference;
      };
      return evaluateQualityPair(
        parseQualityPolicy(resolveReference(inputs.policy)),
        parseQualityReport(resolveReference(inputs.relay)),
        parseQualityReport(resolveReference(inputs.direct)),
      );
    }
    case "parseP2pSessionSnapshot":
      return parseP2pSessionSnapshot(input);
    case "deriveP2pStages": {
      const snapshot = context.raw
        ? (input as P2pSessionSnapshot)
        : parseP2pSessionSnapshot(input);
      return deriveP2pStages(snapshot);
    }
    case "assertSwitchAllowed":
      return assertSwitchAllowed(parseP2pSessionSnapshot(input));
    default:
      throw new Error(`Unknown golden operation: ${vector.operation}`);
  }
}

test("compliance golden base derives the recorded binding stage material", () => {
  assert.equal(document.version, "p2p-compliance-golden-v1");
  assert.match(document.patchSemantics, /merge patch/);
  assert.equal(phaseMaterial.stage, document.derived.stagePreAnswer);
  assert.equal(finalMaterial.stage, document.derived.stageFinal);
  assert.equal(finalMaterial.candidateTicketDigest, document.derived.candidateTicketDigest);
  assert.equal(finalMaterial.sessionScopeDigest, document.derived.sessionScopeDigest);
  assert.equal(finalMaterial.offerDigest, document.derived.offerDigest);
  assert.equal(
    finalMaterial.signalingBindingDigest,
    document.derived.signalingBindingDigest,
  );
  assert.equal(finalMaterial.answerDigest, document.derived.answerDigest);
  assert.equal(
    finalMaterial.transportProfileDigest,
    document.derived.transportProfileDigest,
  );
  assert.equal(finalMaterial.p2pBindingDigest, document.derived.p2pBindingDigest);
  assert.equal(
    deriveCommitTokenDigest(
      {
        p2pSessionId: ticket.p2pSessionId,
        connectionEpoch: 3,
        routeGeneration: ticket.routeGeneration,
        p2pBindingDigest: finalMaterial.p2pBindingDigest,
        writeFenceGeneration: 7,
      },
      sha256,
    ),
    document.derived.commitTokenDigest,
  );
});

for (const vector of document.cases) {
  test(`compliance golden: ${vector.name}`, () => {
    let result: unknown;
    let caught: unknown;
    try {
      result = runVector(vector);
    } catch (error) {
      caught = error;
    }
    if (vector.expected.ok) {
      if (caught !== undefined) throw caught;
      if (Object.hasOwn(vector.expected, "result")) {
        assert.deepEqual(result, vector.expected.result);
      }
      return;
    }
    assert.ok(
      caught instanceof P2pContractError,
      `${vector.name}: expected P2pContractError ${vector.expected.code}, received ${String(caught)}`,
    );
    assert.equal(caught.code, vector.expected.code, `${vector.name}: ${caught.message}`);
  });
}
