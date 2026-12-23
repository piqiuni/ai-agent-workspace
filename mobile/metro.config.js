const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');
const {
  resolveDemoPreviewEnabled,
} = require('./config/demoPreviewFlag.cjs');

const config = getDefaultConfig(__dirname);
const demoPreviewBuild = resolveDemoPreviewEnabled(
  process.env.SOVREL_MOBILE_DEMO_PREVIEW,
);
const demoRuntimeFile = demoPreviewBuild
  ? path.join(__dirname, 'src', 'demo', 'runtime.ts')
  : path.join(__dirname, 'src', 'demo', 'productionRuntime.ts');
const demoUiRuntimeFile = demoPreviewBuild
  ? path.join(__dirname, 'src', 'demo', 'uiRuntime.ts')
  : path.join(__dirname, 'src', 'demo', 'uiProductionRuntime.ts');

config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === '@sovrel-mobile-demo/runtime') {
    return { type: 'sourceFile', filePath: demoRuntimeFile };
  }
  if (moduleName === '@sovrel-mobile-demo/ui') {
    return { type: 'sourceFile', filePath: demoUiRuntimeFile };
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
