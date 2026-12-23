import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(mobileRoot, '..');
const moduleRoot = path.join(mobileRoot, 'modules', 'sovrel-p2p');
const complianceRoot = path.join(moduleRoot, 'compliance');
const require = createRequire(import.meta.url);
const plugin = require(path.join(moduleRoot, 'plugin', 'withSovrelP2p.js'));
const mobilePackage = JSON.parse(read(path.join(mobileRoot, 'package.json')));
const mobileLock = JSON.parse(read(path.join(mobileRoot, 'package-lock.json')));
const appJson = JSON.parse(read(path.join(mobileRoot, 'app.json')));
const moduleConfig = JSON.parse(read(path.join(moduleRoot, 'expo-module.config.json')));
const modulePackage = JSON.parse(read(path.join(moduleRoot, 'package.json')));
const sbom = JSON.parse(read(path.join(complianceRoot, 'sbom.cdx.json')));

function read(file) {
  assert.equal(existsSync(file), true, `missing P2P compliance file: ${file}`);
  return readFileSync(file, 'utf8');
}

function permissionMap(manifest) {
  return new Map(
    (manifest.manifest['uses-permission'] ?? []).map((entry) => [
      entry.$['android:name'],
      entry.$['tools:node'] ?? 'allow',
    ]),
  );
}

function serviceMap(manifest) {
  return new Map(
    (manifest.manifest.application?.[0]?.service ?? []).map((entry) => [
      entry.$['android:name'],
      entry.$['tools:node'] ?? 'allow',
    ]),
  );
}

function readTree(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return readTree(fullPath);
    return entry.isFile() && /\.(?:ts|js|mjs)$/u.test(entry.name) ? [read(fullPath)] : [];
  });
}

function main() {
  assert.equal(mobilePackage.dependencies['@sovrel/p2p-transport'], 'file:../packages/p2p-transport');
  assert.equal(mobilePackage.dependencies['react-native-webrtc'], '155.0.2');
  assert.equal(mobilePackage.dependencies['@config-plugins/react-native-webrtc'], undefined);
  assert.equal(mobileLock.packages[''].dependencies['react-native-webrtc'], '155.0.2');
  const lockWebRtc = mobileLock.packages['node_modules/react-native-webrtc'];
  assert.equal(lockWebRtc.version, '155.0.2');
  assert.equal(
    lockWebRtc.integrity,
    'sha512-r7Y7vbW2axizKxHGd7jVlUoaNRIgVp6JJtM/xeuOKrV2iZX/7T7ixDOZrGfhaThb0VgrfFPs7TxdMdX0j1z3dA==',
  );
  assert.deepEqual(lockWebRtc.dependencies, { 'base64-js': '1.5.1', debug: '4.3.4' });
  assert.equal(mobileLock.packages['node_modules/react-native-webrtc/node_modules/debug'].version, '4.3.4');
  assert.equal(mobileLock.packages['node_modules/react-native-webrtc/node_modules/ms'].version, '2.1.2');
  assert.equal(mobileLock.packages['node_modules/@sovrel/p2p-transport'].link, true);

  assert.deepEqual(moduleConfig.platforms, ['apple', 'android']);
  assert.deepEqual(moduleConfig.apple.modules, ['SovrelP2pModule']);
  assert.deepEqual(moduleConfig.android.modules, ['com.sovrel.mobile.p2p.SovrelP2pModule']);
  assert.equal(modulePackage.peerDependencies['react-native-webrtc'], '155.0.2');
  assert.ok(appJson.expo.plugins.includes('./modules/sovrel-p2p/app.plugin.js'));
  assert.deepEqual(
    [...appJson.expo.android.blockedPermissions].sort(),
    [...plugin.BLOCKED_ANDROID_PERMISSIONS].sort(),
  );

  const kotlin = read(
    path.join(
      moduleRoot,
      'android',
      'src',
      'main',
      'java',
      'com',
      'sovrel',
      'mobile',
      'p2p',
      'SovrelP2pModule.kt',
    ),
  );
  const swift = read(path.join(moduleRoot, 'ios', 'SovrelP2pModule.swift'));
  const tsBridge = read(path.join(moduleRoot, 'src', 'SovrelP2p.ts'));
  const expectedMethods = [
    'getCapabilities',
    'getNetworkSnapshot',
    'requestLocalNetworkPermission',
  ];
  for (const [label, source] of [['kotlin', kotlin], ['swift', swift]]) {
    const declared = [...source.matchAll(/AsyncFunction\("([A-Za-z0-9]+)"\)/gu)]
      .map((match) => match[1])
      .sort();
    assert.deepEqual(declared, [...expectedMethods].sort(), `${label} native methods drifted`);
    assert.match(source, /Name\("SovrelP2p"\)/u);
    assert.match(
      source,
      /Events\("onNetworkChanged", "onNetworkObserverError", "onAppBackgrounded"\)/u,
    );
    assert.match(source, /"networkObserver"/u);
    assert.match(source, /OnDestroy\s*\{/u);
  }
  for (const method of expectedMethods) {
    assert.ok(tsBridge.includes(`${method}(`), `JS optional bridge missing ${method}`);
  }
  assert.match(tsBridge, /requireOptionalNativeModule/u);
  assert.doesNotMatch(tsBridge, /requireNativeModule\s*</u);
  assert.doesNotMatch(
    kotlin + swift,
    /getUserMedia|AudioManager|Bluetooth|VpnService|SYSTEM_ALERT_WINDOW|WAKE_LOCK|AVCapture|AVAudio|isIdleTimerDisabled/u,
    'data-only native module must not initialize media, Bluetooth, VPN, overlay or wake-lock APIs',
  );
  assert.doesNotMatch(kotlin + swift, /Log\.[dviwe]\(|console\.log|print\(|debugPrint/u);
  assert.match(kotlin, /ACCESS_LOCAL_NETWORK/u);
  assert.match(kotlin, /TARGET_API_LOCAL_NETWORK = 37/u);
  assert.match(kotlin, /registerDefaultNetworkCallback/u);
  assert.match(kotlin, /unregisterNetworkCallback/u);
  assert.match(kotlin, /networkObserverState = "failed"/u);
  assert.match(kotlin, /onNetworkObserverError/u);
  assert.match(swift, /NWPathMonitor/u);
  assert.match(swift, /monitor\.cancel\(\)/u);

  const adapterSources = readTree(path.join(mobileRoot, 'src', 'transport', 'p2p')).join('\n');
  assert.doesNotMatch(
    adapterSources,
    /getUserMedia|mediaDevices|addTrack\(|addTransceiver\(|MediaStream|RTCView/u,
    'P2P adapter must remain data-only and never initialize media tracks',
  );
  assert.doesNotMatch(
    adapterSources,
    /console\.(?:log|debug|info|warn|error)\(/u,
    'P2P adapter must not log candidate, SDP or secret-bearing diagnostics',
  );
  assert.match(adapterSources, /require\('react-native-webrtc'\)/u);
  assert.match(adapterSources, /requireOptionalNativeModule/u);

  const manifest36 = {
    manifest: {
      $: {},
      application: [{ $: { 'android:name': '.MainApplication' } }],
    },
  };
  const manifest37 = structuredClone(manifest36);
  plugin.applyManifestPolicy(manifest36, 36);
  plugin.applyManifestPolicy(manifest37, 37);
  const permissions36 = permissionMap(manifest36);
  const permissions37 = permissionMap(manifest37);
  assert.equal(permissions36.get('android.permission.INTERNET'), 'allow');
  assert.equal(permissions36.get('android.permission.ACCESS_NETWORK_STATE'), 'allow');
  assert.equal(permissions36.get(plugin.LOCAL_NETWORK_PERMISSION), 'remove');
  assert.equal(permissions37.get(plugin.LOCAL_NETWORK_PERMISSION), 'allow');
  for (const blocked of plugin.BLOCKED_ANDROID_PERMISSIONS) {
    assert.equal(permissions36.get(blocked), 'remove', `${blocked} must be removed`);
    assert.equal(permissions37.get(blocked), 'remove', `${blocked} must be removed on API 37`);
  }
  for (const manifest of [manifest36, manifest37]) {
    const services = serviceMap(manifest);
    assert.equal(
      services.get(plugin.WEBRTC_MEDIA_PROJECTION_SERVICE),
      'remove',
      'WebRTC MediaProjectionService must be removed from the merged manifest',
    );
  }
  assert.equal(
    manifest36.manifest.application[0]['meta-data'][0].$['android:value'],
    '1',
  );

  const infoPlist = {
    NSCameraUsageDescription: 'unused',
    NSMicrophoneUsageDescription: 'unused',
    NSBluetoothAlwaysUsageDescription: 'unused',
    NSBluetoothPeripheralUsageDescription: 'unused',
  };
  plugin.applyInfoPlistPolicy(infoPlist);
  assert.equal(infoPlist.NSCameraUsageDescription, undefined);
  assert.equal(infoPlist.NSMicrophoneUsageDescription, undefined);
  assert.equal(infoPlist.NSBluetoothAlwaysUsageDescription, undefined);
  assert.equal(infoPlist.NSBluetoothPeripheralUsageDescription, undefined);
  assert.equal(infoPlist.NSLocalNetworkUsageDescription, plugin.LOCAL_NETWORK_USAGE_DESCRIPTION);
  assert.equal(infoPlist.NSBonjourServices, undefined);
  assert.equal(infoPlist.SovrelP2pContractVersion, 1);

  const gradle = plugin.applyGradlePolicy('// root');
  assert.equal(plugin.applyGradlePolicy(gradle), gradle, 'Gradle lock must be idempotent');
  assert.match(gradle, /details\.useVersion '155\.0\.1'/u);
  assert.doesNotMatch(gradle, /155\.\+|155\.0\.0|~>/u);
  const podfileInput = "target 'app' do\n  use_expo_modules!\nend\n";
  const podfile = plugin.applyPodfilePolicy(podfileInput);
  assert.equal(plugin.applyPodfilePolicy(podfile), podfile, 'Podfile lock must be idempotent');
  assert.match(podfile, /pod 'JitsiWebRTC', '155\.0\.1'/u);
  assert.doesNotMatch(podfile, /155\.\+|155\.0\.0|~>/u);

  assert.equal(sbom.bomFormat, 'CycloneDX');
  assert.equal(sbom.specVersion, '1.5');
  const refs = new Set(sbom.components.map((component) => component['bom-ref']));
  for (const expected of [
    'npm:react-native-webrtc@155.0.2',
    'npm:base64-js@1.5.1',
    'npm:debug@4.3.4',
    'npm:ms@2.1.2',
    'npm:event-target-shim@6.0.2',
    'maven:org.jitsi:webrtc:155.0.1',
    'cocoapods:JitsiWebRTC@155.0.1',
  ]) {
    assert.ok(refs.has(expected), `SBOM missing ${expected}`);
  }
  const webrtcSbom = sbom.components.find(
    (component) => component['bom-ref'] === 'npm:react-native-webrtc@155.0.2',
  );
  assert.equal(webrtcSbom.hashes[0].alg, 'SHA-512');
  assert.equal(
    webrtcSbom.hashes[0].content,
    lockWebRtc.integrity.slice('sha512-'.length),
  );
  const jitsiSbom = sbom.components.find(
    (component) => component['bom-ref'] === 'maven:org.jitsi:webrtc:155.0.1',
  );
  assert.equal(jitsiSbom.hashes[0].alg, 'SHA-256');
  assert.equal(
    jitsiSbom.hashes[0].content,
    'b686b7674fd7285ddda369e155ca9663b9787f2b2f470b76691980782e13cd26',
  );
  const eventTargetSbom = sbom.components.find(
    (component) => component['bom-ref'] === 'npm:event-target-shim@6.0.2',
  );
  assert.equal(eventTargetSbom.purl, 'pkg:npm/event-target-shim@6.0.2');
  assert.equal(eventTargetSbom.licenses[0].license.id, 'MIT');
  assert.ok(
    eventTargetSbom.properties?.some(
      (property) => property.name === 'sovrel:bundling' && /Vendored/u.test(property.value),
    ),
    'vendored event-target-shim provenance is incomplete',
  );
  const sbomDependencyMap = new Map(
    sbom.dependencies.map((dependency) => [dependency.ref, dependency.dependsOn ?? []]),
  );
  for (const component of sbom.components) {
    assert.ok(component.purl, `SBOM component missing purl: ${component['bom-ref']}`);
    assert.ok(component.licenses?.length > 0, `SBOM component missing license: ${component['bom-ref']}`);
    assert.ok(
      sbomDependencyMap.has(component['bom-ref']),
      `SBOM dependency graph missing: ${component['bom-ref']}`,
    );
  }
  for (const dependsOn of sbomDependencyMap.get('npm:react-native-webrtc@155.0.2') ?? []) {
    assert.ok(refs.has(dependsOn), `SBOM dependency target missing: ${dependsOn}`);
  }
  for (const expectedDependency of [
    'npm:base64-js@1.5.1',
    'npm:debug@4.3.4',
    'npm:event-target-shim@6.0.2',
    'maven:org.jitsi:webrtc:155.0.1',
    'cocoapods:JitsiWebRTC@155.0.1',
  ]) {
    assert.ok(
      (sbomDependencyMap.get('npm:react-native-webrtc@155.0.2') ?? []).includes(expectedDependency),
      `react-native-webrtc SBOM dependency missing ${expectedDependency}`,
    );
  }

  for (const [name, needle] of [
    ['MIT-react-native-webrtc.txt', /Permission is hereby granted, free of charge/u],
    ['MIT-debug.txt', /The MIT License/u],
    ['MIT-base64-js.txt', /Copyright \(c\) 2014 Jameson Little/u],
    ['MIT-ms.txt', /Copyright \(c\) 2016 Zeit, Inc\./u],
    ['MIT-event-target-shim.txt', /Copyright \(c\) 2015 Toru Nagashima/u],
    ['Apache-2.0.txt', /Apache License\s+Version 2\.0/u],
    ['BSD-3-Clause-WebRTC.txt', /Neither the name of Google/u],
    ['PATENTS-WebRTC.txt', /Additional IP Rights Grant \(Patents\)/u],
  ]) {
    assert.match(read(path.join(complianceRoot, 'licenses', name)), needle, `${name} is incomplete`);
  }
  assert.match(read(path.join(complianceRoot, 'THIRD_PARTY_NOTICES.md')), /event-target-shim/u);

  for (const script of [
    path.join(moduleRoot, 'app.plugin.js'),
    path.join(moduleRoot, 'plugin', 'withSovrelP2p.js'),
  ]) {
    const result = spawnSync(process.execPath, ['--check', script], {
      cwd: mobileRoot,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
  }

  const autolinkCli = path.join(
    mobileRoot,
    'node_modules',
    'expo-modules-autolinking',
    'bin',
    'expo-modules-autolinking.js',
  );
  for (const platform of ['android', 'ios']) {
    const result = spawnSync(
      process.execPath,
      [autolinkCli, 'resolve', '--platform', platform, '--json'],
      { cwd: mobileRoot, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    const resolved = JSON.parse(result.stdout.trim());
    const found = resolved.modules.find((entry) => entry.packageName === 'sovrel-p2p');
    assert.ok(found, `autolinking did not discover sovrel-p2p on ${platform}`);
    assert.match(
      JSON.stringify(found),
      platform === 'android' ? /SovrelP2pModule/u : /SovrelP2p/u,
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
    introspected._internal?.autolinkedModules?.includes('sovrel-p2p'),
    'Expo config introspection did not retain the local P2P module',
  );
  assert.equal(introspected.ios?.infoPlist?.SovrelP2pContractVersion, 1);
  assert.equal(
    introspected.ios?.infoPlist?.NSLocalNetworkUsageDescription,
    plugin.LOCAL_NETWORK_USAGE_DESCRIPTION,
  );
  for (const key of [
    'NSCameraUsageDescription',
    'NSMicrophoneUsageDescription',
    'NSBluetoothAlwaysUsageDescription',
    'NSBluetoothPeripheralUsageDescription',
  ]) {
    assert.equal(introspected.ios?.infoPlist?.[key], undefined, `${key} must not be emitted`);
  }
  const introspectedText = JSON.stringify(introspected);
  assert.ok(
    introspectedText.includes(
      '"android:name":"com.sovrel.mobile.p2p.contractVersion","android:value":"1"',
    ),
    'Android P2P config marker is missing from introspection',
  );
  const introspectedManifest =
    introspected._internal?.modResults?.android?.manifest ?? introspected.android?.manifest;
  assert.ok(introspectedManifest?.manifest, 'Android introspection manifest is missing');
  const introspectedPermissions = permissionMap(introspectedManifest);
  assert.equal(introspectedPermissions.get('android.permission.INTERNET'), 'allow');
  assert.equal(introspectedPermissions.get('android.permission.ACCESS_NETWORK_STATE'), 'allow');
  assert.equal(introspectedPermissions.get(plugin.LOCAL_NETWORK_PERMISSION), 'remove');
  for (const blocked of plugin.BLOCKED_ANDROID_PERMISSIONS) {
    assert.equal(introspectedPermissions.get(blocked), 'remove');
  }
  assert.equal(
    serviceMap(introspectedManifest).get(plugin.WEBRTC_MEDIA_PROJECTION_SERVICE),
    'remove',
    'Introspected manifest must remove WebRTC MediaProjectionService',
  );

  assert.equal(existsSync(path.join(repoRoot, 'packages', 'p2p-transport', 'test', 'golden', 'p2p-compliance-v1.json')), true);
  console.log('[p2p-native] OK: exact pins, MediaProjectionService removal, data-only permissions, autolinking, API 36/37 branch, complete SBOM and vendored license evidence verified');
}

main();
