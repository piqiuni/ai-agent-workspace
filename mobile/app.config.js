const packageJson = require("./package.json");
const appJson = require("./app.json");

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const MAX_BUILD_NUMBER = 2_100_000_000;

function resolveBuildNumber(raw) {
  const value = String(raw ?? "1").trim();
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error("SOVREL_MOBILE_BUILD_NUMBER must be a positive decimal integer");
  }
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric) || numeric > MAX_BUILD_NUMBER) {
    throw new Error(`SOVREL_MOBILE_BUILD_NUMBER must be between 1 and ${MAX_BUILD_NUMBER}`);
  }
  return numeric;
}

function resolveVersion(raw) {
  const value = String(raw || packageJson.version).trim();
  if (!SEMVER_RE.test(value)) {
    throw new Error(`SOVREL_MOBILE_VERSION is not valid SemVer: ${value}`);
  }
  if (value !== packageJson.version) {
    throw new Error(
      `SOVREL_MOBILE_VERSION (${value}) must match mobile/package.json (${packageJson.version})`,
    );
  }
  return value;
}

module.exports = ({ config }) => {
  const base = config && config.name ? config : appJson.expo;
  const version = resolveVersion(process.env.SOVREL_MOBILE_VERSION);
  const buildNumber = resolveBuildNumber(
    process.env.SOVREL_MOBILE_BUILD_NUMBER ?? base.ios?.buildNumber,
  );
  const plugins = [...(base.plugins || [])];
  if (!plugins.some((plugin) => plugin === "./plugins/withAndroidReleaseSigning")) {
    plugins.push("./plugins/withAndroidReleaseSigning");
  }

  return {
    ...base,
    version,
    ios: {
      ...base.ios,
      buildNumber: String(buildNumber),
    },
    android: {
      ...base.android,
      versionCode: buildNumber,
    },
    plugins,
  };
};

module.exports.resolveBuildNumber = resolveBuildNumber;
module.exports.resolveVersion = resolveVersion;
