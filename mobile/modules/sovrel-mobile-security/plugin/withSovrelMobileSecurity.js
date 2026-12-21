const { AndroidConfig, withAndroidManifest, withInfoPlist } = require('expo/config-plugins');

function withSovrelMobileSecurity(config) {
  config = withInfoPlist(config, (mod) => {
    mod.modResults.SovrelMobileSecurityContractVersion = 1;
    return mod;
  });
  config = withAndroidManifest(config, (mod) => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
    const metadata = application['meta-data'] ?? [];
    const name = 'com.sovrel.mobile.security.contractVersion';
    const existing = metadata.find((entry) => entry.$?.['android:name'] === name);
    if (existing) {
      existing.$['android:value'] = '1';
    } else {
      metadata.push({
        $: {
          'android:name': name,
          'android:value': '1',
        },
      });
    }
    application['meta-data'] = metadata;
    return mod;
  });
  return config;
}

module.exports = withSovrelMobileSecurity;
