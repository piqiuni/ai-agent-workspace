import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(testDir, '..');
const moduleRoot = path.join(mobileRoot, 'modules', 'sovrel-mobile-security');
const iosDir = path.join(moduleRoot, 'ios');
const podspec = readFileSync(path.join(iosDir, 'SovrelMobileSecurity.podspec'), 'utf8');
const buildScript = readFileSync(
  path.join(moduleRoot, 'scripts', 'build-ios-core.mjs'),
  'utf8',
);
const androidBuildScript = readFileSync(
  path.join(moduleRoot, 'scripts', 'build-android-core.mjs'),
  'utf8',
);

function normalized(value: string): string {
  return value.replaceAll('\\', '/');
}

function assertNoDoubledIosPath(relativePath: string): void {
  const resolved = normalized(path.resolve(iosDir, relativePath));
  assert.equal(
    resolved.includes('/ios/ios/'),
    false,
    `pod-relative path must not resolve through ios/ios: ${relativePath} -> ${resolved}`,
  );
}

test('iOS podspec paths resolve from the ios pod root without doubled ios/ios segments', () => {
  assert.match(podspec, /s\.source_files\s*=\s*'\*\*\/\*\.\{swift,h\}'/u);
  assert.equal(podspec.includes("'ios/"), false);

  for (const relativePath of ['**/*.{swift,h}', '../core/**/*', '../scripts/*.mjs']) {
    assertNoDoubledIosPath(relativePath);
  }
  assert.equal(existsSync(path.resolve(iosDir, 'SovrelMobileSecurityModule.swift')), true);
  assert.equal(existsSync(path.resolve(iosDir, 'SovrelMobileSecurityCore.h')), true);
  assert.equal(existsSync(path.resolve(iosDir, '..', 'core', 'Cargo.toml')), true);
  assert.equal(
    existsSync(path.resolve(iosDir, '..', 'scripts', 'build-ios-core.mjs')),
    true,
  );
  assert.ok(
    readdirSync(iosDir).some((entry) => entry.endsWith('.swift')),
    'pod source glob must discover Swift sources',
  );
});

test('iOS build phase and linker resolve the generated static library from the ios root', () => {
  assert.match(
    podspec,
    /node "\$\{PODS_TARGET_SRCROOT\}\/\.\.\/scripts\/build-ios-core\.mjs"/u,
  );
  assert.match(
    podspec,
    /'LIBRARY_SEARCH_PATHS'\s*=>\s*'"\$\{PODS_TARGET_SRCROOT\}\/build"'/u,
  );
  assert.match(podspec, /-lsovrel_mobile_security_core/u);
  assert.match(
    buildScript,
    /path\.join\(output, 'libsovrel_mobile_security_core\.a'\)/u,
  );

  const output = normalized(path.resolve(iosDir, 'build', 'libsovrel_mobile_security_core.a'));
  assert.equal(output.endsWith('/ios/build/libsovrel_mobile_security_core.a'), true);
  assert.equal(output.includes('/ios/ios/'), false);
});

test('iOS podspec propagates static Rust library linker settings to host app target', () => {
  const userTargetMatch = /s\.user_target_xcconfig\s*=\s*\{([\s\S]*?)^\s*\}/mu.exec(podspec);
  assert.ok(userTargetMatch, 'podspec must define s.user_target_xcconfig block');
  const userTargetBlock = userTargetMatch[1];
  assert.ok(typeof userTargetBlock === 'string', 'podspec must define s.user_target_xcconfig body');
  assert.match(
    userTargetBlock,
    /'LIBRARY_SEARCH_PATHS'\s*=>\s*'\$\(inherited\) "\$\{PODS_ROOT\}\/\.\.\/\.\.\/modules\/sovrel-mobile-security\/ios\/build"'/u,
  );
  assert.match(
    userTargetBlock,
    /'OTHER_LDFLAGS'\s*=>\s*'\$\(inherited\) -lsovrel_mobile_security_core'/u,
  );
  assert.equal(
    normalized(
      path.resolve(mobileRoot, 'ios', 'Pods', '../../modules/sovrel-mobile-security/ios/build'),
    ),
    normalized(path.resolve(iosDir, 'build')),
  );
});

test('Android build script invokes cargo ndk with coreDir as cwd so Cargo.toml resolves', () => {
  assert.equal(existsSync(path.join(moduleRoot, 'core', 'Cargo.toml')), true);
  assert.match(androidBuildScript, /const output = path\.resolve\(/u);
  assert.match(androidBuildScript, /const coreDir = path\.join\(root, 'core'\);/u);
  assert.match(androidBuildScript, /const manifest = path\.join\(coreDir, 'Cargo\.toml'\);/u);
  assert.match(
    androidBuildScript,
    /function run\(command, args, cwd = root\)\s*\{\s*const result = spawnSync\(command, args, \{ cwd, stdio: 'inherit' \}\);/u,
  );
  assert.match(
    androidBuildScript,
    /run\('cargo', \[[\s\S]*?'ndk',[\s\S]*?'--release',\s*\],\s*coreDir\);/u,
  );
});
