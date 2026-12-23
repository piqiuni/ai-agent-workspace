import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { copyFor } from '../src/i18n/copy';
import { presentP2pPathStatus } from '../src/features/connect/p2pStatusPresentation';
import {
  INITIAL_P2P_PATH_STATUS,
  P2P_STAY_ON_RELAY_REASONS,
  type P2pPathStatusSnapshot,
} from '../src/transport/routes/p2pPathTypes';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(testDir, '..');

function read(rel: string): string {
  return fs.readFileSync(path.join(mobileRoot, rel), 'utf8');
}

function snap(overrides: Partial<P2pPathStatusSnapshot>): P2pPathStatusSnapshot {
  return Object.freeze({ ...INITIAL_P2P_PATH_STATUS, ...overrides });
}

test('presentP2pPathStatus claims Direct ONLY when all 4 direct preconditions hold', () => {
  const en = copyFor('en').connect;
  const zh = copyFor('zh').connect;

  const fullDirect = snap({
    effectivePath: 'direct',
    switchState: 'committed',
    authState: 'authenticated',
    qualityState: 'passed',
    relayReady: true,
    stayOnRelayReason: 'none',
  });
  assert.equal(presentP2pPathStatus(fullDirect, en).label, 'Direct acceleration active');
  assert.equal(presentP2pPathStatus(fullDirect, en).isDirect, true);
  assert.equal(presentP2pPathStatus(fullDirect, zh).label, '已直连加速');
  assert.equal(presentP2pPathStatus(fullDirect, zh).isDirect, true);

  // Dropping ANY of the 4 preconditions prevents claiming Direct.
  const partialCases: P2pPathStatusSnapshot[] = [
    snap({ effectivePath: 'relay', switchState: 'committed', authState: 'authenticated', qualityState: 'passed', relayReady: true }),
    snap({ effectivePath: 'direct', switchState: 'committing', authState: 'authenticated', qualityState: 'passed', relayReady: true }),
    snap({ effectivePath: 'direct', switchState: 'committed', authState: 'handshaking', qualityState: 'passed', relayReady: true }),
    snap({ effectivePath: 'direct', switchState: 'committed', authState: 'authenticated', qualityState: 'sampling', relayReady: true }),
  ];
  for (const s of partialCases) {
    const pe = presentP2pPathStatus(s, en);
    const pz = presentP2pPathStatus(s, zh);
    assert.equal(pe.isDirect, false);
    assert.equal(pz.isDirect, false);
    assert.notEqual(pe.label, en.p2pPathDirect);
    assert.notEqual(pz.label, zh.p2pPathDirect);
  }
});

test('background checking states show Relay checking label and never leak technical terms', () => {
  const en = copyFor('en').connect;
  const zh = copyFor('zh').connect;

  const checkingStates: Partial<P2pPathStatusSnapshot>[] = [
    { candidateState: 'gathering' },
    { candidateState: 'complete', iceState: 'checking' },
    { candidateState: 'complete', iceState: 'connected', authState: 'handshaking' },
    { candidateState: 'complete', iceState: 'connected', authState: 'authenticated', qualityState: 'sampling' },
    { switchState: 'preparing' },
    { switchState: 'barrier' },
    { switchState: 'committing' },
    { stayOnRelayReason: 'checking_direct' },
  ];
  for (const override of checkingStates) {
    const s = snap({ effectivePath: 'relay', relayReady: true, ...override });
    const pe = presentP2pPathStatus(s, en);
    const pz = presentP2pPathStatus(s, zh);
    assert.equal(pe.label, 'Connected via Relay (checking direct path)');
    assert.equal(pz.label, '正在通过中继连接（后台评估直连）');
    assert.equal(pe.isDirect, false);
    assert.equal(pz.isDirect, false);
  }

  const forbidden = /\b(IP|IPv4|IPv6|NAT|srflx|prflx|host|candidate|ICE|DTLS|SCTP|SDP|STUN|TURN|Noise|ufrag|port)\b|\d{1,3}(?:\.\d{1,3}){3}|:\d{2,5}/i;
  for (const reason of P2P_STAY_ON_RELAY_REASONS) {
    const pe = presentP2pPathStatus(snap({ effectivePath: 'relay', relayReady: true, stayOnRelayReason: reason }), en);
    const pz = presentP2pPathStatus(snap({ effectivePath: 'relay', relayReady: true, stayOnRelayReason: reason }), zh);
    assert.doesNotMatch(`${pe.label} ${pe.reason}`, forbidden, `en:${reason}`);
    assert.doesNotMatch(`${pz.label} ${pz.reason}`, forbidden, `zh:${reason}`);
    assert.doesNotMatch(`${pe.label} ${pe.reason}`, /_[a-z]+/, `en raw code:${reason}`);
    assert.doesNotMatch(`${pz.label} ${pz.reason}`, /_[a-z]+/, `zh raw code:${reason}`);
  }
});

test('P2P UI and route modules remain strictly read-only, RN-safe, and free of demo imports', () => {
  const row = read('src/features/connect/P2pPathStatusRow.tsx');
  assert.doesNotMatch(row, /\b(Switch|Toggle|Pressable|TouchableOpacity|Button|TextInput|Picker|ActionButton)\b/);
  assert.doesNotMatch(row, /\bonPress\b|\bonValueChange\b|\bonChangeText\b/);

  const summary = read('src/features/connect/ConnectionSummaryCard.tsx');
  assert.match(summary, /presentP2pPathStatus\(/);
  assert.doesNotMatch(summary, /\b(Switch|Toggle|Picker)\b/);

  const screen = read('src/features/connect/ConnectionScreen.tsx');
  assert.match(screen, /<P2pPathStatusRow\s+status=\{p2pPathStatus\}\s*\/>/);
  assert.ok(screen.split(/\r?\n/).length <= 800, 'ConnectionScreen.tsx must stay <= 800 lines');

  const provider = read('src/features/connect/ConnectionProvider.tsx');
  assert.match(provider, /disabledP2pHandoffCoordinator/);
  assert.match(provider, /policy:\s*null/);
  assert.match(provider, /AppState\.currentState/);
  assert.match(provider, /AppState\.addEventListener/);
  assert.match(provider, /onRelayReauthenticated\(relayContext\)/);
  assert.match(provider, /genuinelyRevoked/);
  assert.match(provider, /p2pPathStatus,/);

  const routeFiles = [
    'src/transport/routes/p2pPathTypes.ts',
    'src/transport/routes/p2pPathGuards.ts',
    'src/transport/routes/p2pDiagnostics.ts',
    'src/transport/routes/p2pRelaySignaling.ts',
    'src/transport/routes/p2pQualityEvaluator.ts',
    'src/transport/routes/p2pHandoffContract.ts',
    'src/transport/routes/p2pPathController.ts',
  ];
  for (const rel of routeFiles) {
    const src = read(rel);
    assert.doesNotMatch(src, /\bBuffer\b/, `${rel} must not use Node Buffer`);
    assert.doesNotMatch(src, /['"]node:/, `${rel} must not import node:* built-ins`);
    assert.doesNotMatch(src, /\bdemoData\b|fixtures\//, `${rel} must not import fixtures`);
  }
});
