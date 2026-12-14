import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { acceptedFor, appendArtifactAcceptance, artifactReference,
  ensureArtifactLedger, listArtifactAcceptance, requireCanonicalReference } from "../src/pm/artifacts/ledger.js";
import type { ArtifactAcceptanceInput } from "../src/pm/artifacts/types.js";

const artifactRef = artifactReference("p", "artifact_a");
const versionRef = artifactReference("p", "artifact_a", "artifact-version_v1");
const targetRef = 'sovrel-ref:v1:["p","work-item","markdown","MD-001"]';
function fixture() {
  const database = new DatabaseSync(":memory:");
  ensureArtifactLedger(database);
  let at = 100;
  const versions = new Set([JSON.stringify([artifactRef, versionRef])]);
  const options = { now: () => at++, assertVersion: (artifact: string, version: string) => {
    assert.ok(versions.has(JSON.stringify([artifact, version])), "Unknown artifact version");
  } };
  const input: ArtifactAcceptanceInput = { operationId: "op", targetRef, artifactRef, versionRef,
    action: "accept", evidence: [{ artifactRef, versionRef, digest: null, criterionRef: null }] };
  return { database, options, input, versions };
}

test("artifact identity uses ADR0030 scopes and rejects foreign, malformed and legacy hub tuples", () => {
  assert.equal(artifactRef, 'sovrel-ref:v1:["p","artifact","artifact","artifact_a"]');
  assert.equal(versionRef, 'sovrel-ref:v1:["p","artifact-version","artifact_a","artifact-version_v1"]');
  assert.throws(() => artifactReference("p", "bare-id"));
  assert.throws(() => artifactReference("p", "artifact_a", "version_v1"));
  assert.throws(() => requireCanonicalReference("other", artifactRef));
  assert.throws(() => requireCanonicalReference("p", 'sovrel-ref:v1:[ "p","artifact","artifact","artifact_a"]'));
  const { database, options, input } = fixture();
  try {
    assert.throws(() => appendArtifactAcceptance(database, "u", "p", {
      ...input, artifactRef: 'sovrel-ref:v1:["p","artifact","hub","artifact_a"]',
    }, options));
    assert.throws(() => appendArtifactAcceptance(database, "u", "p", {
      ...input, versionRef: artifactReference("p", "artifact_other", "artifact-version_v1"),
    }, options));
    assert.equal(listArtifactAcceptance(database, "u", "p").length, 0);
  } finally { database.close(); }
});

test("human acceptance preserves immutable receipts and explicit version-specific revocations", () => {
  const { database, options, input, versions } = fixture();
  try {
    const accept = appendArtifactAcceptance(database, "u", "p", input, options);
    assert.deepEqual(accept.actor, { kind: "human", userId: "u" });
    assert.equal(accept.at, 100);
    assert.equal(acceptedFor([accept], targetRef, versionRef), true);
    versions.clear();
    // A known receipt remains readable after its source version disappears.
    assert.deepEqual(appendArtifactAcceptance(database, "u", "p", input, options), accept);
    assert.throws(() => appendArtifactAcceptance(database, "u", "p", { ...input, note: "changed" }, options));
    versions.add(JSON.stringify([artifactRef, versionRef]));
    const revoke = appendArtifactAcceptance(database, "u", "p", {
      ...input, operationId: "revoke", action: "revoke", targetAcceptEventId: accept.eventId,
    }, options);
    const events = listArtifactAcceptance(database, "u", "p", versionRef);
    assert.equal(events.length, 2);
    assert.deepEqual(events[0], accept);
    assert.equal(revoke.targetAcceptEventId, accept.eventId);
    assert.equal(acceptedFor(events, targetRef, versionRef), false);
    assert.equal(acceptedFor(events, targetRef, artifactReference("p", "artifact_a", "artifact-version_v2")), false);
    assert.equal(listArtifactAcceptance(database, "other", "p").length, 0);
    assert.equal(listArtifactAcceptance(database, "u", "other").length, 0);
  } finally { database.close(); }
});

test("non-string operation IDs cannot append acceptance events", () => {
  const { database, options, input } = fixture();
  try {
    for (const operationId of [undefined, null, 123, {}, ["valid"]]) {
      assert.throws(() => appendArtifactAcceptance(database, "u", "p",
        { ...input, operationId } as ArtifactAcceptanceInput, options),
      (error: unknown) => (error as { status: number }).status === 400);
    }
    assert.equal(listArtifactAcceptance(database, "u", "p").length, 0);
  } finally { database.close(); }
});

test("revocations cannot cross target, version or user, and failure never appends an event", () => {
  const { database, options, input } = fixture();
  try {
    const accept = appendArtifactAcceptance(database, "u", "p", input, options);
    const revoke = { ...input, operationId: "revoke", action: "revoke" as const,
      targetAcceptEventId: accept.eventId };
    assert.throws(() => appendArtifactAcceptance(database, "other", "p", revoke, options));
    assert.throws(() => appendArtifactAcceptance(database, "u", "p", {
      ...revoke, targetRef: 'sovrel-ref:v1:["p","work-item","markdown","MD-002"]',
    }, options));
    assert.throws(() => appendArtifactAcceptance(database, "u", "p", {
      ...input, operationId: "bad-evidence", evidence: [{
        artifactRef, versionRef: artifactReference("p", "artifact_other", "artifact-version_v1"),
        digest: null, criterionRef: null,
      }],
    }, options));
    assert.equal(listArtifactAcceptance(database, "u", "p").length, 1);
    appendArtifactAcceptance(database, "u", "p", revoke, options);
    assert.throws(() => appendArtifactAcceptance(database, "u", "p", {
      ...revoke, operationId: "revoke-again",
    }, options));
    assert.equal(listArtifactAcceptance(database, "u", "p").length, 2);
  } finally { database.close(); }
});
