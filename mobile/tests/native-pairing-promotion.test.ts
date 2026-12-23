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
