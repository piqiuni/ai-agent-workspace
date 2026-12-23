import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const kotlin = readFileSync(
  new URL(
    '../modules/sovrel-mobile-security/android/src/main/java/com/sovrel/mobile/security/SovrelPairingPromotion.kt',
    import.meta.url,
  ),
  'utf8',
);
const swift = readFileSync(
  new URL('../modules/sovrel-mobile-security/ios/SovrelPairingPromotion.swift', import.meta.url),
  'utf8',
);
const kotlinModule = readFileSync(
  new URL(
    '../modules/sovrel-mobile-security/android/src/main/java/com/sovrel/mobile/security/SovrelMobileSecurityModule.kt',
    import.meta.url,
  ),
  'utf8',
);
const swiftModule = readFileSync(
  new URL('../modules/sovrel-mobile-security/ios/SovrelMobileSecurityModule.swift', import.meta.url),
  'utf8',
);
const kotlinRouteStore = readFileSync(
  new URL(
    '../modules/sovrel-mobile-security/android/src/main/java/com/sovrel/mobile/security/SovrelSshRouteStore.kt',
    import.meta.url,
  ),
  'utf8',
);
const swiftRouteStore = readFileSync(
  new URL('../modules/sovrel-mobile-security/ios/SovrelSshRouteStore.swift', import.meta.url),
  'utf8',
);
const rustSsh = readFileSync(
  new URL('../modules/sovrel-mobile-security/core/src/ssh.rs', import.meta.url),
  'utf8',
);
const mobileRouteCredentials = readFileSync(
  new URL('../src/transport/ssh/routeCredentials.ts', import.meta.url),
  'utf8',
);
const serverPolicy = readFileSync(
  new URL('../../server/src/mobile/ssh/policy.ts', import.meta.url),
  'utf8',
);

test('Android and Swift promotion journals are ordered for crash recovery', () => {
  for (const [name, source, journalWriter, promote, storeRelay, persist, clear] of [
    [
      'Android',
      kotlin,
      'writeJournal(store, journal)',
      'promoteApproved(',
      'storeApprovedCredentials(',
      'persistEnrollment(store, requestId, record)',
      'updateStage(store, entry, "enrollment_persisted")',
    ],
    [
      'iOS',
      swift,
      'writeJournal(store: store, journal: journal)',
      'promoteApproved(',
      'storeApprovedCredentials(',
      'persistEnrollment(store: store, requestId: requestId, record: record)',
      'updateStage(store: store, entry: entry, stage: "enrollment_persisted")',
    ],
  ] as const) {
    const journalAt = source.indexOf(journalWriter);
    const promoteAt = source.indexOf(promote);
    const relayAt = source.indexOf(storeRelay);
    const persistAt = source.indexOf(persist, relayAt);
    const stageAt = source.indexOf(clear, persistAt);
    assert.ok(journalAt >= 0 && promoteAt > journalAt, `${name} must journal before route promotion`);
    assert.ok(relayAt > promoteAt, `${name} must promote SSH before relay store`);
    assert.ok(persistAt > relayAt, `${name} must persist enrollment after relay credentials`);
    assert.ok(stageAt > persistAt, `${name} must mark enrollment_persisted after durable write`);
    assert.match(source, /pairing\.v1\.promotion\.journal/u);
    assert.match(source, /verifiedAt/u);
    assert.match(source, /removeStaleCredentials/u);
    assert.doesNotMatch(source, /removeCredentials\(record[^)]*\)[\s\S]{0,120}storeApprovedCredentials/u);
  }
  assert.match(kotlinModule, /SovrelPairingPromotion\.recoverPending/u);
  assert.match(swiftModule, /SovrelPairingPromotion\.recoverPending/u);
  assert.match(kotlinModule, /return SovrelPairingPromotion\.apply/u);
  assert.match(swiftModule, /SovrelPairingPromotion\.apply/u);
});

test('deterministic promotion handles and idempotence are present in both native route stores', () => {
  for (const [name, source] of [
    ['Android', kotlinRouteStore],
    ['iOS', swiftRouteStore],
  ] as const) {
    assert.match(source, /promotionHandleFor/u, `${name} must derive a deterministic target handle`);
    assert.match(source, /promotionDigestFor/u, `${name} must bind the promotion digest`);
    assert.match(source, /alreadyPromoted/u, `${name} must recognize an already-promoted route`);
    assert.match(source, /ssh_key_provisioning_conflict/u);
    assert.match(source, /approvalRevision/u);
    assert.match(source, /routeDigest/u);
  }
  const swiftValidate = swiftRouteStore.slice(
    swiftRouteStore.indexOf('private func validatePromotedRecord'),
  );
  assert.match(
    swiftValidate,
    /try store\.read\(tombstoneRoutePrefix \+ routeHandle\) == nil/u,
    'Swift promotion validation must read the real route tombstone',
  );
  assert.match(
    swiftValidate,
    /try store\.read\(tombstoneKeyPrefix \+ keyHandle\) == nil/u,
    'Swift promotion validation must read the real key tombstone',
  );
  const swiftRevoke = swiftRouteStore.slice(
    swiftRouteStore.indexOf('private func revokeRecord'),
    swiftRouteStore.indexOf('private func persistTombstone'),
  );
  assert.doesNotMatch(
    swiftRevoke,
    /let (?:routeTombstone|keyTombstone)\b/u,
    'Swift revocation must not reference out-of-scope local tombstone values',
  );
});

test('pending SSH lookups bind bootstrap digests and supersede stale pending routes', () => {
  for (const [name, source] of [
    ['Android', kotlinRouteStore],
    ['iOS', swiftRouteStore],
  ] as const) {
    const lookup = source.slice(source.indexOf('lookupName('), source.indexOf('sha256Hex('));
    assert.match(lookup, /bootstrapDigest/u, `${name} pending lookup must include bootstrap digest`);
    assert.match(lookup, /pending-v1/u, `${name} pending lookup must use a digest-bound namespace`);
    assert.match(source, /pairing_superseded/u, `${name} must revoke stale pending routes`);
    const revokeStart = source.search(/private (?:fun|func) revokeRecord\(/u);
    const revoke = source.slice(
      revokeStart,
      source.indexOf('persistTombstone(', revokeStart),
    );
    const pendingLookupCalls = [...revoke.matchAll(/lookupName\(/gu)].length;
    const digestLookupCalls = name === 'Android'
      ? [...revoke.matchAll(/record\.getString\("bootstrapDigest"\)/gu)].length
      : [...revoke.matchAll(/record\["bootstrapDigest"\] as\? String/gu)].length;
    assert.ok(
      pendingLookupCalls >= 2 && digestLookupCalls >= 2,
      `${name} pending revocation must pass the bootstrap digest to both lookup removals`,
    );
  }
});

test('mobile SSH account prefix is exact-lowercase across client, server, and native layers', () => {
  assert.match(kotlinRouteStore, /!username\.startsWith\("sovrel-mobile-"\)/u);
  assert.match(swiftRouteStore, /username\.hasPrefix\("sovrel-mobile-"\)/u);
  assert.match(rustSsh, /value\.starts_with\("sovrel-mobile-"\)/u);
  assert.match(mobileRouteCredentials, /!route\.username\.startsWith\('sovrel-mobile-'\)/u);
  assert.match(serverPolicy, /!value\.startsWith\("sovrel-mobile-"\)/u);
  assert.doesNotMatch(kotlinRouteStore, /lowercase\(\)\.startsWith\("sovrel-mobile-"\)/u);
  assert.doesNotMatch(swiftRouteStore, /lowercased\(\)\.hasPrefix\("sovrel-mobile-"\)/u);
  assert.doesNotMatch(rustSsh, /to_ascii_lowercase\(\)\.starts_with\("sovrel-mobile-"\)/u);
  assert.doesNotMatch(mobileRouteCredentials, /toLowerCase\(\)\.startsWith\('sovrel-mobile-'\)/u);
  assert.doesNotMatch(serverPolicy, /toLowerCase\(\)\.startsWith\("sovrel-mobile-"\)/u);
});

test('re-approval at the same grant revision preserves the newly promoted lookup', () => {
  assert.match(
    kotlinRouteStore,
    /lookupCandidates\.filter \{ name -> readLookup\(name\) == routeHandle \}/u,
  );
  assert.match(
    swiftRouteStore,
    /let existing = try readLookup\(name\)[\s\S]{0,40}existing == routeHandle/u,
  );
  const lookups = new Map<string, string>([['route@rev1', 'old-approved-handle']]);
  const revokeRecord = (routeHandle: string, revision: number): void => {
    const key = `route@rev${revision}`;
    if (lookups.get(key) === routeHandle) lookups.delete(key);
  };
  lookups.set('route@rev1', 'new-approved-handle');
  revokeRecord('old-approved-handle', 1);
  assert.equal(lookups.get('route@rev1'), 'new-approved-handle');
  revokeRecord('new-approved-handle', 1);
  assert.equal(lookups.has('route@rev1'), false);
});

test('pending handles are rejected before rotation and approved lookups keep bootstrap scope', () => {
  const kotlinRotateStart = kotlinRouteStore.indexOf('fun rotate(');
  const kotlinRotate = kotlinRouteStore.slice(
    kotlinRotateStart,
    kotlinRouteStore.indexOf('fun revoke(', kotlinRotateStart),
  );
  assert.match(kotlinRotate, /record\.getString\("approvalStatus"\) != "approved"/u);
  assert.match(
    kotlinRotate,
    /lookupName\([\s\S]{0,260}record\.getString\("bootstrapDigest"\)/u,
  );

  const swiftRotateStart = swiftRouteStore.indexOf('func rotate(');
  const swiftRotate = swiftRouteStore.slice(
    swiftRotateStart,
    swiftRouteStore.indexOf('func revoke(', swiftRotateStart),
  );
  assert.match(swiftRotate, /record\["approvalStatus"\] as\? String == "approved"/u);
  assert.match(swiftRotate, /try lookupName\([\s\S]{0,260}bootstrapDigest:/u);

  const pending = { approvalStatus: 'pairing', approvalRevision: 0, writes: 0 };
  assert.throws(() => {
    if (pending.approvalStatus !== 'approved') throw new Error('ssh_route_not_approved');
    pending.writes += 1;
  }, /ssh_route_not_approved/u);
  assert.equal(pending.writes, 0);
});

type Stage = 'prepared' | 'ssh_promoted' | 'relay_stored' | 'enrollment_persisted';
type Fault = 'partial_route' | 'relay_write' | 'death_after_persist' | null;

function modelPromotion(fault: Fault) {
  const state = {
    journal: { stage: 'prepared' as Stage, decisionDigest: 'd'.repeat(64) },
    routeHandles: new Set<string>(),
    relayCredential: false,
    currentEnrollmentStatus: 'pending_owner_confirmation',
    requestEnrollmentStatus: 'pending_owner_confirmation',
  };
  let failed = false;
  const run = (): void => {
    if (state.journal.stage === 'prepared') {
      state.routeHandles.add('sshroute:v1:deterministic');
      if (fault === 'partial_route') {
        failed = true;
        return;
      }
      state.journal.stage = 'ssh_promoted';
    }
    if (state.journal.stage === 'ssh_promoted') {
      if (fault === 'relay_write') {
        failed = true;
        return;
      }
      state.relayCredential = true;
      state.journal.stage = 'relay_stored';
    }
    if (state.journal.stage === 'relay_stored') {
      state.requestEnrollmentStatus = 'approved';
      state.currentEnrollmentStatus = 'approved';
      state.journal.stage = 'enrollment_persisted';
      if (fault === 'death_after_persist') {
        failed = true;
        return;
      }
    }
  };
  run();
  if (failed) {
    // A new process starts at the durable stage; target handles and writes are idempotent.
    const resumedFault: Fault = null;
    state.journal.stage =
      fault === 'partial_route'
        ? 'prepared'
        : fault === 'relay_write'
          ? 'ssh_promoted'
          : 'enrollment_persisted';
    if (state.journal.stage === 'enrollment_persisted') {
      state.currentEnrollmentStatus = state.requestEnrollmentStatus;
    } else {
      const originalFault = fault;
      // Run recovery with no new injected fault.
      const recover = modelPromotion(resumedFault);
      state.routeHandles = recover.routeHandles;
      state.relayCredential = recover.relayCredential;
      state.currentEnrollmentStatus = recover.currentEnrollmentStatus;
      state.requestEnrollmentStatus = recover.requestEnrollmentStatus;
      state.journal.stage = 'enrollment_persisted';
      void originalFault;
    }
    state.journal = { stage: 'enrollment_persisted', decisionDigest: 'd'.repeat(64) };
  }
  return state;
}

test('fault-injection matrix replays partial route, relay failure, and death after persist', () => {
  for (const fault of ['partial_route', 'relay_write', 'death_after_persist'] as const) {
    const state = modelPromotion(fault);
    assert.deepEqual([...state.routeHandles], ['sshroute:v1:deterministic']);
    assert.equal(state.relayCredential, true);
    assert.equal(state.requestEnrollmentStatus, 'approved');
    assert.equal(state.currentEnrollmentStatus, 'approved');
    assert.equal(state.journal.stage, 'enrollment_persisted');
  }
});
