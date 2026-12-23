import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

import {
  createMobileRuntimeConfig,
  parseConfiguredGatewayHttpPort,
} from '../src/config/gatewayPort';
import { createPairingPortValidationStrategy } from '../src/features/connect/bootstrap';
import { pairingErrorCopyKey } from '../src/features/connect/presentation';
import { copyFor } from '../src/i18n/copy';

const require = createRequire(import.meta.url);
const appConfig = require('../app.config.js') as {
  resolveGatewayHttpPort(value: unknown): number | undefined;
  resolveGatewayHttpOrigin(value: unknown): string | undefined;
  resolveSshHostKeyAlgorithm(value: unknown): string | undefined;
};

test('trusted Gateway HTTP port comes from build config without an 8060 fallback', () => {
  assert.equal(parseConfiguredGatewayHttpPort(undefined), undefined);
  assert.equal(parseConfiguredGatewayHttpPort(''), undefined);
  assert.equal(parseConfiguredGatewayHttpPort('19000'), 19_000);
  assert.equal(parseConfiguredGatewayHttpPort(22_000), 22_000);
  assert.equal(appConfig.resolveGatewayHttpPort(undefined), undefined);
  assert.equal(appConfig.resolveGatewayHttpPort('19000'), 19_000);
  for (const invalid of ['0', '65536', '19.5', 'port']) {
    assert.throws(() => appConfig.resolveGatewayHttpPort(invalid));
  }
  assert.deepEqual(createMobileRuntimeConfig({}), {
    gatewayHttpPort: undefined,
    gatewayHttpOrigin: undefined,
  });
  assert.deepEqual(createMobileRuntimeConfig({ gatewayHttpPort: '19000' }), {
    gatewayHttpPort: 19_000,
    gatewayHttpOrigin: undefined,
  });
  assert.equal(appConfig.resolveGatewayHttpOrigin('https://gateway.example.test'), 'https://gateway.example.test');
  assert.equal(appConfig.resolveGatewayHttpOrigin('http://127.0.0.1:8060'), 'http://127.0.0.1:8060');
  for (const invalid of [
    'http://gateway.example.test',
    'https://user:pass@gateway.example.test',
    'https://gateway.example.test/path',
  ]) {
    assert.throws(() => appConfig.resolveGatewayHttpOrigin(invalid));
  }
});

test('SSH Host Key algorithm is explicit trusted build config', () => {
  assert.equal(appConfig.resolveSshHostKeyAlgorithm(undefined), undefined);
  assert.equal(appConfig.resolveSshHostKeyAlgorithm(''), undefined);
  for (const algorithm of [
    'ssh-ed25519',
    'ecdsa-sha2-nistp256',
    'ecdsa-sha2-nistp384',
    'rsa-sha2-512',
    'rsa-sha2-256',
  ]) {
    assert.equal(appConfig.resolveSshHostKeyAlgorithm(algorithm), algorithm);
  }
  assert.throws(() => appConfig.resolveSshHostKeyAlgorithm('rsa-sha1'));
});

test('pairing port strategy requires explicit config and distinguishes local vs server-only validation', () => {
  assert.throws(() => createPairingPortValidationStrategy({} as never));
  const serverOnly = createPairingPortValidationStrategy({ gatewayHttpPort: undefined });
  assert.equal(serverOnly.localValidation, false);
  assert.equal(serverOnly.rejectsMobileProtocolPort(8060), true);
  assert.equal(serverOnly.rejectsMobileProtocolPort(19_000), false);

  const local = createPairingPortValidationStrategy({ gatewayHttpPort: 19_000 });
  assert.equal(local.localValidation, true);
  assert.equal(local.rejectsMobileProtocolPort(19_000), true);
  assert.equal(local.rejectsMobileProtocolPort(19_001), false);
});

test('legacy route and port conflict errors have explicit localized copy', () => {
  assert.equal(
    pairingErrorCopyKey('legacy_ssh_route_upgrade_required'),
    'errorLegacyRouteUpgrade',
  );
  assert.equal(
    pairingErrorCopyKey('mobile_protocol_port_conflict'),
    'errorMobilePortConflict',
  );
  assert.match(
    copyFor('en').connect.errorLegacyRouteUpgrade,
    /legacy route/i,
  );
  assert.match(
    copyFor('zh').connect.errorMobilePortConflict,
    /端口冲突/,
  );
});
