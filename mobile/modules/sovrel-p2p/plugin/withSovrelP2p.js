const {
  AndroidConfig,
  withAndroidManifest,
  withInfoPlist,
  withPodfile,
  withProjectBuildGradle,
} = require('expo/config-plugins');

const CONTRACT_VERSION = '1';
const JITSI_WEBRTC_ANDROID_VERSION = '155.0.1';
const JITSI_WEBRTC_IOS_VERSION = '155.0.1';
const LOCAL_NETWORK_PERMISSION = 'android.permission.ACCESS_LOCAL_NETWORK';
const WEBRTC_MEDIA_PROJECTION_SERVICE =
  'com.oney.WebRTCModule.MediaProjectionService';
const REQUIRED_ANDROID_PERMISSIONS = Object.freeze([
  'android.permission.INTERNET',
  'android.permission.ACCESS_NETWORK_STATE',
]);
const BLOCKED_ANDROID_PERMISSIONS = Object.freeze([
  'android.permission.CAMERA',
  'android.permission.RECORD_AUDIO',
  'android.permission.MODIFY_AUDIO_SETTINGS',
  'android.permission.BLUETOOTH',
  'android.permission.BLUETOOTH_ADMIN',
  'android.permission.BLUETOOTH_CONNECT',
  'android.permission.BLUETOOTH_SCAN',
  'android.permission.SYSTEM_ALERT_WINDOW',
  'android.permission.WAKE_LOCK',
  'android.permission.VIBRATE',
  'android.permission.READ_EXTERNAL_STORAGE',
  'android.permission.WRITE_EXTERNAL_STORAGE',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION',
]);
const REMOVED_IOS_USAGE_DESCRIPTIONS = Object.freeze([
  'NSCameraUsageDescription',
  'NSMicrophoneUsageDescription',
  'NSBluetoothAlwaysUsageDescription',
  'NSBluetoothPeripheralUsageDescription',
]);
const LOCAL_NETWORK_USAGE_DESCRIPTION =
  'Sovrel 使用本地网络尝试连接你的电脑以加速传输；拒绝后仍可继续通过中继连接。';
const GRADLE_BEGIN = '// sovrel-p2p-native-lock:begin';
const GRADLE_END = '// sovrel-p2p-native-lock:end';
const POD_BEGIN = '# sovrel-p2p-native-lock:begin';
const POD_END = '# sovrel-p2p-native-lock:end';

function resolveAndroidTargetSdk(options, config) {
  const raw =
    options?.androidTargetSdkVersion ??
    process.env.SOVREL_ANDROID_TARGET_SDK_VERSION ??
    config?.android?.targetSdkVersion ??
    36;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 24 || value > 99) {
    throw new Error('SovrelP2p androidTargetSdkVersion must be an integer in 24..99');
  }
  return value;
}

function setAndroidPermission(manifest, name, mode) {
  const permissions = manifest.manifest['uses-permission'] ?? [];
  const existing = permissions.find((entry) => entry?.$?.['android:name'] === name);
  if (existing) {
    existing.$ = existing.$ ?? {};
    if (mode === 'remove') {
      existing.$['tools:node'] = 'remove';
    } else {
      delete existing.$['tools:node'];
    }
  } else {
    permissions.push({
      $: {
        'android:name': name,
        ...(mode === 'remove' ? { 'tools:node': 'remove' } : {}),
      },
    });
  }
  manifest.manifest['uses-permission'] = permissions;
}

function setAndroidMetadata(manifest) {
  const application = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
  const metadata = application['meta-data'] ?? [];
  const name = 'com.sovrel.mobile.p2p.contractVersion';
  const existing = metadata.find((entry) => entry?.$?.['android:name'] === name);
  if (existing) {
    existing.$['android:value'] = CONTRACT_VERSION;
  } else {
    metadata.push({
      $: {
        'android:name': name,
        'android:value': CONTRACT_VERSION,
      },
    });
  }
  application['meta-data'] = metadata;
}

function setAndroidRemovedService(manifest, serviceName, aliases = []) {
  const application = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
  const removedNames = new Set([serviceName, ...aliases]);
  const services = (application.service ?? []).filter(
    (entry) => !removedNames.has(entry?.$?.['android:name']),
  );
  services.push({
    $: {
      'android:name': serviceName,
      'tools:node': 'remove',
    },
  });
  application.service = services;
}

function applyManifestPolicy(manifest, androidTargetSdkVersion) {
  if (!manifest.manifest.$) manifest.manifest.$ = {};
  manifest.manifest.$['xmlns:tools'] = 'http://schemas.android.com/tools';
  for (const permission of BLOCKED_ANDROID_PERMISSIONS) {
    setAndroidPermission(manifest, permission, 'remove');
  }
  for (const permission of REQUIRED_ANDROID_PERMISSIONS) {
    setAndroidPermission(manifest, permission, 'allow');
  }
  setAndroidPermission(
    manifest,
    LOCAL_NETWORK_PERMISSION,
    androidTargetSdkVersion >= 37 ? 'allow' : 'remove',
  );
  setAndroidRemovedService(manifest, WEBRTC_MEDIA_PROJECTION_SERVICE, [
    '.MediaProjectionService',
  ]);
  setAndroidMetadata(manifest);
  return manifest;
}

function applyInfoPlistPolicy(infoPlist) {
  for (const key of REMOVED_IOS_USAGE_DESCRIPTIONS) delete infoPlist[key];
  infoPlist.NSLocalNetworkUsageDescription = LOCAL_NETWORK_USAGE_DESCRIPTION;
  infoPlist.SovrelP2pContractVersion = 1;
  return infoPlist;
}

function upsertMarkedBlock(contents, begin, end, block, anchorPattern) {
  const beginAt = contents.indexOf(begin);
  const endAt = contents.indexOf(end);
  if (beginAt >= 0 && endAt > beginAt) {
    const lineStart = contents.lastIndexOf('\n', beginAt - 1) + 1;
    return `${contents.slice(0, lineStart)}${block}${contents.slice(endAt + end.length)}`;
  }
  if (anchorPattern) {
    const match = anchorPattern.exec(contents);
    if (!match || match.index === undefined) {
      throw new Error('SovrelP2p config plugin could not find the Podfile target block');
    }
    const insertAt = match.index + match[0].length;
    return `${contents.slice(0, insertAt)}\n${block}${contents.slice(insertAt)}`;
  }
  return `${contents.replace(/\s*$/u, '')}\n\n${block}\n`;
}

function applyGradlePolicy(contents) {
  const block = [
    GRADLE_BEGIN,
    'allprojects {',
    '  configurations.all {',
    '    resolutionStrategy.eachDependency { details ->',
    "      if (details.requested.group == 'org.jitsi' && details.requested.name == 'webrtc') {",
    `        details.useVersion '${JITSI_WEBRTC_ANDROID_VERSION}'`,
    '      }',
    '    }',
    '  }',
    '}',
    GRADLE_END,
  ].join('\n');
  return upsertMarkedBlock(contents, GRADLE_BEGIN, GRADLE_END, block, null);
}

function applyPodfilePolicy(contents) {
  const block = [
    `  ${POD_BEGIN}`,
    `  pod 'JitsiWebRTC', '${JITSI_WEBRTC_IOS_VERSION}'`,
    `  ${POD_END}`,
  ].join('\n');
  return upsertMarkedBlock(
    contents,
    POD_BEGIN,
    POD_END,
    block,
    /^[ \t]*target\s+['"][^'"]+['"]\s+do\s*$/mu,
  );
}

function withSovrelP2p(config, options = {}) {
  const androidTargetSdkVersion = resolveAndroidTargetSdk(options, config);
  config = withAndroidManifest(config, (mod) => {
    applyManifestPolicy(mod.modResults, androidTargetSdkVersion);
    return mod;
  });
  config = withInfoPlist(config, (mod) => {
    applyInfoPlistPolicy(mod.modResults);
    return mod;
  });
  config = withProjectBuildGradle(config, (mod) => {
    mod.modResults.contents = applyGradlePolicy(mod.modResults.contents);
    return mod;
  });
  config = withPodfile(config, (mod) => {
    mod.modResults.contents = applyPodfilePolicy(mod.modResults.contents);
    return mod;
  });
  return config;
}

module.exports = withSovrelP2p;
module.exports.BLOCKED_ANDROID_PERMISSIONS = BLOCKED_ANDROID_PERMISSIONS;
module.exports.REQUIRED_ANDROID_PERMISSIONS = REQUIRED_ANDROID_PERMISSIONS;
module.exports.JITSI_WEBRTC_ANDROID_VERSION = JITSI_WEBRTC_ANDROID_VERSION;
module.exports.JITSI_WEBRTC_IOS_VERSION = JITSI_WEBRTC_IOS_VERSION;
module.exports.LOCAL_NETWORK_PERMISSION = LOCAL_NETWORK_PERMISSION;
module.exports.WEBRTC_MEDIA_PROJECTION_SERVICE = WEBRTC_MEDIA_PROJECTION_SERVICE;
module.exports.LOCAL_NETWORK_USAGE_DESCRIPTION = LOCAL_NETWORK_USAGE_DESCRIPTION;
module.exports.resolveAndroidTargetSdk = resolveAndroidTargetSdk;
module.exports.applyManifestPolicy = applyManifestPolicy;
module.exports.applyInfoPlistPolicy = applyInfoPlistPolicy;
module.exports.applyGradlePolicy = applyGradlePolicy;
module.exports.applyPodfilePolicy = applyPodfilePolicy;
