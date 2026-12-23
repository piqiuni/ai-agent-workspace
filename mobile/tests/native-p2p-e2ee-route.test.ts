import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

function nativeSource(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

test('Android and iOS native E2EE bridges handle P2P bindings without route fallback', () => {
  const android = nativeSource(
    '../modules/sovrel-mobile-security/android/src/main/java/com/sovrel/mobile/security/SovrelMobileSecurityModule.kt',
  );
  const ios = nativeSource(
    '../modules/sovrel-mobile-security/ios/SovrelMobileSecurityModule.swift',
  );

  assert.match(
    android,
    /when \(route\["kind"\] as\? String\)[\s\S]{0,250}"relay"[\s\S]{0,400}"ssh"[\s\S]{0,500}"p2p"[\s\S]{0,500}else -> throw SovrelSecurityException\("invalid_binding"\)/,
  );
  assert.match(
    android,
    /route\["bindingVersion"\] != "p2p-binding-v1"[\s\S]{0,500}hexDigestInput\(route\["p2pBindingDigest"\]\)[\s\S]{0,500}base64\(digest\)/,
  );
  assert.match(android, /text\.length != 64\) return null/);
  assert.match(android, /in 'a'\.\.'f'[\s\S]{0,500}bytes\.any \{ it != 0\.toByte\(\) \}/);

  assert.match(
    ios,
    /switch routeKind[\s\S]{0,250}case "relay":[\s\S]{0,500}case "ssh":[\s\S]{0,650}case "p2p":[\s\S]{0,650}lowercaseHexDigest\(route\["p2pBindingDigest"\]\)[\s\S]{0,500}base64\(digest\)/,
  );
  assert.match(ios, /case "p2p":[\s\S]{0,900}default:\s*throw sovrelError\("invalid_binding"\)/);
  assert.match(ios, /bytes\.count == 64 else \{ return nil \}/);
  assert.match(ios, /case 97\.\.\.102[\s\S]{0,600}output\.contains\(where: \{ \$0 != 0 \}\)/);
});
