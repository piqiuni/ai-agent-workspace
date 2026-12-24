import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(mobileRoot, '..');
const moduleRoot = path.join(mobileRoot, 'modules', 'sovrel-mobile-security');
const androidSource = path.join(
  moduleRoot,
  'android',
  'src',
  'main',
  'java',
  'com',
  'sovrel',
  'mobile',
  'security',
  'SovrelMobileSecurityModule.kt',
);
const iosSource = path.join(moduleRoot, 'ios', 'SovrelMobileSecurityModule.swift');
const androidAll = [
  androidSource,
  path.join(
    moduleRoot,
    'android',
    'src',
    'main',
    'java',
    'com',
    'sovrel',
    'mobile',
    'security',
    'SovrelNativeStore.kt',
  ),
  path.join(
    moduleRoot,
    'android',
    'src',
    'main',
    'java',
    'com',
    'sovrel',
    'mobile',
    'security',
    'SovrelCoreNative.kt',
  ),
  path.join(
    moduleRoot,
    'android',
    'src',
    'main',
    'java',
    'com',
    'sovrel',
    'mobile',
    'security',
    'SovrelRelayTransport.kt',
  ),
  path.join(
    moduleRoot,
    'android',
    'src',
    'main',
    'java',
    'com',
    'sovrel',
    'mobile',
    'security',
    'SovrelRelayCredentialStore.kt',
  ),
  path.join(
    moduleRoot,
    'android',
    'src',
    'main',
    'java',
    'com',
    'sovrel',
    'mobile',
    'security',
    'SovrelSshRouteStore.kt',
  ),
  path.join(
    moduleRoot,
    'android',
    'src',
    'main',
    'java',
    'com',
    'sovrel',
    'mobile',
    'security',
    'SovrelSshRuntime.kt',
  ),
  path.join(
    moduleRoot,
    'android',
    'src',
    'main',
    'java',
    'com',
    'sovrel',
    'mobile',
    'security',
    'SovrelPairingPromotion.kt',
  ),
].map(read).join('\n');
const appleAll = [
  iosSource,
  path.join(moduleRoot, 'ios', 'SovrelCoreNative.swift'),
  path.join(moduleRoot, 'ios', 'SovrelKeychainStore.swift'),
  path.join(moduleRoot, 'ios', 'SovrelRelayTransport.swift'),
  path.join(moduleRoot, 'ios', 'SovrelRelayCredentialStore.swift'),
  path.join(moduleRoot, 'ios', 'SovrelSshRouteStore.swift'),
  path.join(moduleRoot, 'ios', 'SovrelSshRuntime.swift'),
  path.join(moduleRoot, 'ios', 'SovrelPairingPromotion.swift'),
].map(read).join('\n');
const expectedMethods = [
  'getCapabilities',
  'getOrCreateDeviceIdentity',
  'verifyGatewayIdentity',
  'beginPairingEnrollment',
  'probePairing',
  'applyPairingDecision',
  'markPairingSubmitted',
  'getRelayCredentialStatus',
  'applyRelayCredentialRefresh',
  'revokeDevice',
  'relayOpen',
  'relaySend',
  'relayPoll',
  'relayClose',
  'e2eeStartInitiator',
  'e2eeCreateInitiatorMessage',
  'e2eeAcceptResponderMessage',
  'e2eeFinishInitiator',
  'e2eeSeal',
  'e2eeOpen',
  'e2eeClose',
  'sshRoutePrepare',
  'sshRouteAuthorize',
  'sshRoutesRevoke',
  'sshKeyExport',
  'sshKeyRotate',
  'sshKeyRevoke',
  'signSshAuthorizedKeyMutation',
  'sshOpenFixedForward',
  'sshPoll',
  'sshSend',
  'sshClose',
];

function read(file) {
  assert.equal(existsSync(file), true, `missing native module file: ${file}`);
  return readFileSync(file, 'utf8');
}

const moduleConfig = JSON.parse(read(path.join(moduleRoot, 'expo-module.config.json')));
assert.deepEqual(moduleConfig.platforms, ['apple', 'android']);
assert.deepEqual(moduleConfig.apple.modules, ['SovrelMobileSecurityModule']);
assert.deepEqual(moduleConfig.android.modules, [
  'com.sovrel.mobile.security.SovrelMobileSecurityModule',
]);

const appConfig = JSON.parse(read(path.join(mobileRoot, 'app.json')));
assert.ok(
  appConfig.expo.plugins.includes('./modules/sovrel-mobile-security/app.plugin.js'),
  'app config must load the native module config plugin',
);

const kotlin = read(androidSource);
const swift = read(iosSource);
const podspec = read(path.join(moduleRoot, 'ios', 'SovrelMobileSecurity.podspec'));
const gradle = read(path.join(moduleRoot, 'android', 'build.gradle'));
for (const [name, source] of [['android', kotlin], ['apple', swift]]) {
  const declared = new Set(
    [...source.matchAll(/AsyncFunction\("([A-Za-z0-9]+)"\)/gu)].map((match) => match[1]),
  );
  assert.deepEqual(
    [...declared].sort(),
    [...expectedMethods].sort(),
    `${name} module methods must match the JS bridge contract`,
  );
  for (const capability of [
    'fallbackLabel',
    'secureEnrollmentStorage',
    'enrollmentTransport',
    'secureCredentialStorage',
    'credentialIssuance',
    'noiseState',
  ]) {
    assert.ok(source.includes(`"${capability}"`), `${name} capabilities missing ${capability}`);
  }
}
assert.match(androidAll, /AndroidKeyStore/u);
assert.match(androidAll, /setIsStrongBoxBacked/u);
assert.match(androidAll, /setUserAuthenticationRequired\(false\)/u);
assert.match(androidAll, /AES\/GCM\/NoPadding/u);
assert.match(androidAll, /os-keystore-wrapped-software/u);
assert.match(androidAll, /KeyProperties\.SECURITY_LEVEL_STRONGBOX/u);
assert.match(androidAll, /KeyProperties\.SECURITY_LEVEL_TRUSTED_ENVIRONMENT/u);
assert.match(androidAll, /wrappingKeySecurityLevel/u);
assert.doesNotMatch(androidAll, /securityLevel\s*!=\s*KeyProperties\.SECURITY_LEVEL_SOFTWARE/u);
assert.doesNotMatch(androidAll, /KeyInfo\.SECURITY_LEVEL_/u);
assert.match(appleAll, /kSecUseDataProtectionKeychain/u);
assert.match(appleAll, /kSecAttrAccessibleWhenUnlockedThisDeviceOnly/u);
assert.match(appleAll, /SecureEnclave\.isAvailable/u);
assert.match(appleAll, /os-keychain-software/u);
assert.doesNotMatch(androidAll + appleAll, /console\.log|Log\.[dviwe]\(|print\(/u);
assert.doesNotMatch(androidAll + appleAll, /issueRelayJoinCredential|storeRelayJoinCredential/u);
for (const [name, source, p2pBranch] of [
  ['Android', kotlin, /"p2p"\s*->/u],
  ['iOS', swift, /case\s+"p2p"\s*:/u],
]) {
  assert.match(source, p2pBranch, `${name} E2EE route switch must handle P2P explicitly`);
  assert.match(source, /p2pBindingDigest/u, `${name} must forward the P2P binding digest`);
  assert.match(source, /p2p-binding-v1/u, `${name} must enforce the P2P binding version`);
}
for (const source of [androidAll, appleAll]) {
  assert.match(source, /verify_pairing_decision/u);
  assert.match(source, /hash_mobile_grants/u);
  assert.match(source, /requestedGrantsDigest/u);
  assert.match(source, /requestedGrants/u);
  assert.match(source, /requestedRoutes/u);
  assert.match(source, /derive_relay_credential/u);
  assert.match(source, /derive_relay_epoch_credential/u);
  assert.match(source, /verify_relay_credential_refresh/u);
  assert.match(source, /device_identity_mismatch/u);
}
assert.match(androidAll, /maxQueuedBytes/u);
assert.match(androidAll, /followRedirects\(false\)/u);
assert.match(androidAll, /4011 -> "control_unavailable"/u);
assert.match(appleAll, /maxQueuedBytes/u);
for (const [name, source] of [['Android', androidAll], ['iOS', appleAll]]) {
  assert.match(source, /ssh\.v1\.seed\./u, `${name} raw SSH seed storage missing`);
  assert.match(source, /ssh\.v1\.route\.index/u, `${name} SSH route index missing`);
  assert.match(source, /ssh\.v1\.revocation\.journal/u, `${name} durable revocation journal missing`);
  assert.match(source, /ssh\.v1\.revocation\.epoch/u, `${name} revocation epoch missing`);
  assert.match(source, /ssh_quiesce_credential/u, `${name} SSH rotation quiesce missing`);
  assert.match(source, /ssh_revoke_credential/u, `${name} SSH credential revocation missing`);
  assert.match(source, /ssh_route_install/u, `${name} SSH route approval install missing`);
  assert.match(source, /ssh_route_revoke/u, `${name} SSH route revocation missing`);
  assert.match(source, /beginDeviceRevocation/u, `${name} device revocation fence missing`);
  assert.match(source, /retryPendingRevocations/u, `${name} revocation recovery missing`);
  assert.doesNotMatch(
    source,
    /privateSeed/u,
    `${name} must not materialize SSH private seed JSON/string fields`,
  );
  assert.doesNotMatch(
    source,
    /AsyncFunction\("(?:sshExec|sshShell|sshPty|sshSftp|sshSocks|sshLocalForward|sshRemoteForward|sshAgentForward)"\)/u,
    `${name} native SSH bridge must expose only the fixed direct-tcpip lifecycle`,
  );
}
assert.match(
  kotlin,
  /AsyncFunction\("revokeDevice"\)\s*\{[\s\S]{0,120}synchronized\(sshLock\)/u,
  'Android device revocation must share the SSH lifecycle lock',
);
assert.match(
  swift,
  /AsyncFunction\("revokeDevice"\)\s*\{[\s\S]{0,160}sshLock\.lock\(\)/u,
  'iOS device revocation must share the SSH lifecycle lock',
);
const sshNativeContract = read(
  path.join(mobileRoot, 'src', 'transport', 'ssh', 'nativeContracts.ts'),
);
assert.match(sshNativeContract, /sshOpenFixedForward/u);
assert.doesNotMatch(
  sshNativeContract,
  /sshExec|sshShell|sshPty|sshSftp|sshSocks|sshLocalForward|sshRemoteForward|sshAgentForward/u,
  'TypeScript SSH bridge contract must not expose shell, PTY, SFTP, SOCKS or arbitrary forwarding',
);
assert.doesNotMatch(
  sshNativeContract,
  /privateSeed/u,
  'TypeScript SSH bridge must never carry private seed fields',
);
const connectionProvider = read(
  path.join(mobileRoot, 'src', 'features', 'connect', 'ConnectionProvider.tsx'),
);
assert.match(
  connectionProvider,
  /createPairingEnrollmentTransport\([\s\S]{0,240}ssh: runtimeRef\.current\.ssh/u,
  'Pairing provider must pass the native-capable SSH dialer to SSH bootstraps',
);
const connectionRuntime = read(
  path.join(mobileRoot, 'src', 'features', 'connect', 'runtime.ts'),
);
assert.match(
  connectionRuntime,
  /createNativeSshDirectDialer\(nativeBridge\.bridge/u,
  'Default runtime must bind a compatible native SSH bridge',
);
assert.match(
  connectionRuntime,
  /sshHostKeyAlgorithm !== undefined/u,
  'SSH native bridge must require explicit Host Key algorithm configuration',
);
assert.match(
  connectionProvider,
  /sshCredentials\?\.revokeGateway\(/u,
  'Gateway removal must revoke native SSH route credentials',
);
assert.match(
  connectionProvider,
  /rotateSelectedSshRouteKey/u,
  'The production provider must expose SSH key rotation',
);
assert.match(
  read(path.join(mobileRoot, 'src', 'features', 'connect', 'ConnectionScreen.tsx')),
  /testID="rotate-ssh-key"/u,
  'The connection UI must expose the production SSH key rotation caller',
);
const pairingCoordinator = read(
  path.join(mobileRoot, 'src', 'features', 'connect', 'pairingCoordinator.ts'),
);
assert.match(
  pairingCoordinator,
  /sshCredentials\.prepare\(/u,
  'Pairing must prepare a route credential before SSH enrollment',
);
assert.match(
  pairingCoordinator,
  /uploadSshAuthorizedKey/u,
  'Pairing must upload the restrictive authorized_keys line before dialing',
);
assert.match(
  read(path.join(mobileRoot, 'src', 'features', 'connect', 'connectionController.ts')),
  /ssh_tunnel_close_failed/u,
  'Connection controller must preserve SSH close failure state',
);
const androidPromotion = read(
  path.join(
    moduleRoot,
    'android',
    'src',
    'main',
    'java',
    'com',
    'sovrel',
    'mobile',
    'security',
    'SovrelPairingPromotion.kt',
  ),
);
const applePromotion = read(path.join(moduleRoot, 'ios', 'SovrelPairingPromotion.swift'));
for (const [name, source] of [
  ['Android', androidPromotion],
  ['iOS', applePromotion],
]) {
  assert.match(source, /pairing\.v1\.promotion\.journal/u);
  assert.match(source, /recoverPending/u);
  assert.match(source, /promoteApproved/u);
  assert.match(source, /storeApprovedCredentials/u);
  assert.match(source, /removeStaleCredentials/u);
  assert.match(source, /persistEnrollment/u);
  const promoteAt = source.indexOf('promoteApproved');
  const storeAt = source.indexOf('storeApprovedCredentials');
  const staleAt = source.indexOf('removeStaleCredentials');
  assert.ok(
    promoteAt >= 0 && storeAt > promoteAt && staleAt > storeAt,
    `${name} promotion must be replayable in route -> relay-store -> stale-prune order`,
  );
  assert.ok(
    source.indexOf('put("verifiedAt"') >= 0 || source.indexOf('"verifiedAt": now') >= 0,
    `${name} promotion journal must retain the verification time for restart recovery`,
  );
}
for (const [name, source] of [
  ['Android', kotlin],
  ['iOS', swift],
]) {
  assert.match(
    source,
    /SovrelPairingPromotion\.recoverPending/u,
    `${name} secure store open must reconcile pending pairing promotions`,
  );
}
for (const source of [androidAll, appleAll]) {
  assert.match(source, /promotionHandleFor/u, 'promotion target handles must be deterministic');
  assert.match(source, /promotionDigestFor/u, 'promotion records must be digest-bound');
  assert.match(source, /alreadyPromoted/u, 'promotion retries must recognize an existing promotion');
  assert.match(source, /ssh_key_provisioning_conflict/u);
}
const provisioningUploader = read(
  path.join(mobileRoot, 'src', 'transport', 'ssh', 'authorizedKeyProvisioning.ts'),
);
assert.match(
  provisioningUploader,
  /createGatewaySshAuthorizedKeyUploader/u,
  'Production mobile must ship a default authorized_keys uploader',
);
assert.match(
  connectionProvider,
  /createGatewaySshAuthorizedKeyUploader\(/u,
  'GatewayConnectionProvider must wire the default uploader when no test override is supplied',
);
assert.match(
  read(path.join(mobileRoot, 'src', 'transport', 'mobileProtocolClient.ts')),
  /parsed\.type === 'terminal'[\s\S]{0,900}authorization_revoked/u,
  'Mobile protocol must preserve authenticated authorization_revoked terminal signals',
);
assert.match(
  read(path.join(mobileRoot, 'src', 'features', 'connect', 'connectionController.ts')),
  /cleanupReason === 'authorization_revoked'[\s\S]{0,180}#invalidateAuthorization/u,
  'Connection controller must distinguish authorization revocation from ordinary peer close',
);
const androidRevoke = androidAll.slice(androidAll.indexOf('private fun revokeDevice'));
assert.ok(
  androidRevoke.indexOf('PENDING_REVOKE_KEY') <
    androidRevoke.indexOf('put("op", "revoke_identity")'),
  'Android pending-revoke journal must be written before core invalidation',
);
assert.ok(
  androidRevoke.lastIndexOf('PENDING_REVOKE_KEY') >
    androidRevoke.indexOf('nativeStore.clear()'),
  'Android must restore the pending-revoke journal when core invalidation fails',
);
const appleRevoke = appleAll.slice(appleAll.indexOf('private func revokeDevice'));
assert.ok(
  appleRevoke.indexOf('store.write(pendingRevokeKey') <
    appleRevoke.indexOf('["op": "revoke_identity"]'),
  'iOS pending-revoke journal must be written before core invalidation',
);
assert.ok(
  appleRevoke.lastIndexOf('store.write(pendingRevokeKey') >
    appleRevoke.indexOf('try store.clear()'),
  'iOS must restore the pending-revoke journal when core invalidation fails',
);
const rustCore = [
  path.join(moduleRoot, 'core', 'src', 'identity.rs'),
  path.join(moduleRoot, 'core', 'src', 'runtime.rs'),
  path.join(moduleRoot, 'core', 'src', 'ssh.rs'),
].map(read).join('\n');
assert.match(rustCore, /verify_pairing_decision/u);
assert.match(rustCore, /pairing_state_transition_rejected/u);
assert.match(rustCore, /pairing_decision_binding_invalid/u);
assert.match(rustCore, /mobile_grant_set_digest/u);
assert.match(rustCore, /hash_mobile_grants/u);
assert.match(rustCore, /derive_relay_join_credential/u);
const rustSsh = read(path.join(moduleRoot, 'core', 'src', 'ssh.rs'));
const rustManifest = read(path.join(moduleRoot, 'core', 'Cargo.toml'));
assert.match(rustManifest, /russh = \{ version = "=0\.67\.1"/u);
assert.match(rustSsh, /PinnedHostKeyHandler/u);
assert.match(rustSsh, /channel_open_direct_tcpip\("127\.0\.0\.1"/u);
assert.match(rustSsh, /fn validate_route_handle/u);
assert.match(rustSsh, /mobileProtocolPort/u);
assert.match(rustSsh, /ssh_route_not_approved/u);
assert.match(rustSsh, /fn quiesce_credential/u);
assert.match(rustSsh, /credential_revoked/u);
assert.match(rustSsh, /fn install_route/u);
assert.match(rustSsh, /fn revoke_route/u);
assert.match(rustSsh, /open_with_seed/u);
assert.match(rustSsh, /revocation_epoch/u);
assert.match(
  read(path.join(repoRoot, 'server', 'src', 'mobile', 'ssh', 'policy.ts')),
  /startsWith\("sovrel-mobile-"\)/u,
  'Server SSH policy must require the sovrel-mobile- dedicated account prefix',
);
assert.doesNotMatch(
  rustCore,
  /"ssh_key_issue"|"ssh_key_inspect"|"ssh_open"/u,
  'Rust JSON dispatch must not expose private-seed lifecycle operations',
);
assert.match(gradle, /build-android-core\.mjs/u);
assert.match(podspec, /build-ios-core\.mjs/u);
assert.match(podspec, /lsovrel_mobile_security_core/u);
const productionJoinSources = [
  path.join(mobileRoot, 'src', 'transport', 'relay', 'relayTransport.ts'),
  path.join(mobileRoot, 'src', 'transport', 'relay', 'nativeRelayDialer.ts'),
  path.join(mobileRoot, 'src', 'features', 'connect', 'pairingEnrollmentTransport.ts'),
  path.join(mobileRoot, 'src', 'security', 'nativeRuntimeBridge.ts'),
  path.join(mobileRoot, 'src', 'security', 'nativeSecurityAdapter.ts'),
].map(read).join('\n');
assert.doesNotMatch(
  productionJoinSources,
  /joinCredential|issueRelayJoinCredential|storeRelayJoinCredential|CredentialRelayDialer|encodeRelayJoinFrame|decodeRelayJoinFrame/u,
  'production JavaScript must not receive or send Relay JOIN credentials',
);
assert.equal(
  existsSync(path.join(mobileRoot, 'src', 'transport', 'relay', 'relayWire.ts')),
  false,
  'JOIN wire encoding must stay outside production JavaScript',
);
assert.match(productionJoinSources, /relayOpen[\s\S]*relaySend[\s\S]*relayPoll[\s\S]*relayClose/u);

const autolinkCli = path.join(
  mobileRoot,
  'node_modules',
  'expo-modules-autolinking',
  'bin',
  'expo-modules-autolinking.js',
);
for (const platform of ['android', 'ios']) {
  const result = spawnSync(process.execPath, [autolinkCli, 'resolve', '--platform', platform, '--json'], {
    cwd: mobileRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const resolved = JSON.parse(result.stdout.trim());
  const found = resolved.modules.find((entry) => entry.packageName === 'sovrel-mobile-security');
  assert.ok(found, `autolinking did not discover SovrelMobileSecurity on ${platform}`);
  assert.ok(
    JSON.stringify(found).toLowerCase().includes('sovrelmobileSecurity'.toLowerCase()),
    `autolinking did not retain the native module class on ${platform}`,
  );
}

const expoConfig = spawnSync(
  process.execPath,
  [
    path.join(mobileRoot, 'node_modules', 'expo', 'bin', 'cli'),
    'config',
    '--type',
    'introspect',
    '--json',
  ],
  { cwd: mobileRoot, encoding: 'utf8' },
);
assert.equal(expoConfig.status, 0, expoConfig.stderr);
const introspected = JSON.parse(expoConfig.stdout);
assert.ok(
  introspected._internal?.autolinkedModules?.includes('sovrel-mobile-security'),
  'Expo config introspection did not retain the local native module',
);
assert.equal(introspected.ios?.infoPlist?.SovrelMobileSecurityContractVersion, 1);
assert.ok(
  JSON.stringify(introspected).includes(
    '"android:name":"com.sovrel.mobile.security.contractVersion","android:value":"1"',
  ),
  'Android config plugin marker is missing',
);

for (const script of [
  path.join(moduleRoot, 'app.plugin.js'),
  path.join(moduleRoot, 'plugin', 'withSovrelMobileSecurity.js'),
  path.join(moduleRoot, 'scripts', 'build-android-core.mjs'),
  path.join(moduleRoot, 'scripts', 'build-ios-core.mjs'),
]) {
  const syntax = spawnSync(process.execPath, ['--check', script], {
    cwd: mobileRoot,
    encoding: 'utf8',
  });
  assert.equal(syntax.status, 0, syntax.stderr);
}

assert.equal(existsSync(path.join(repoRoot, 'packages', 'mobile-e2ee', 'Cargo.toml')), true);
console.log(`[native-security] OK: ${expectedMethods.length} methods, Android/iOS autolinking and config verified`);
