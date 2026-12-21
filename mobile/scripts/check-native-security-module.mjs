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
].map(read).join('\n');
const appleAll = [
  iosSource,
  path.join(moduleRoot, 'ios', 'SovrelCoreNative.swift'),
  path.join(moduleRoot, 'ios', 'SovrelKeychainStore.swift'),
].map(read).join('\n');
const expectedMethods = [
  'getCapabilities',
  'getOrCreateDeviceIdentity',
  'verifyGatewayIdentity',
  'beginPairingEnrollment',
  'probePairing',
  'applyPairingDecision',
  'issueRelayJoinCredential',
  'storeRelayJoinCredential',
  'revokeDevice',
  'e2eeStartInitiator',
  'e2eeCreateInitiatorMessage',
  'e2eeAcceptResponderMessage',
  'e2eeFinishInitiator',
  'e2eeSeal',
  'e2eeOpen',
  'e2eeClose',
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
assert.match(appleAll, /kSecUseDataProtectionKeychain/u);
assert.match(appleAll, /kSecAttrAccessibleWhenUnlockedThisDeviceOnly/u);
assert.match(appleAll, /SecureEnclave\.isAvailable/u);
assert.match(appleAll, /os-keychain-software/u);
assert.doesNotMatch(androidAll + appleAll, /console\.log|Log\.[dviwe]\(|print\(/u);
assert.match(gradle, /build-android-core\.mjs/u);
assert.match(podspec, /build-ios-core\.mjs/u);
assert.match(podspec, /lsovrel_mobile_security_core/u);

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
