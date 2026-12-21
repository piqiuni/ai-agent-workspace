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
