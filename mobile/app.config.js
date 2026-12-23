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

function resolveGatewayHttpPort(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const value = String(raw).trim();
  if (!/^[0-9]+$/.test(value)) {
    throw new Error("SOVREL_MOBILE_GATEWAY_HTTP_PORT must be an integer in 1-65535");
  }
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error("SOVREL_MOBILE_GATEWAY_HTTP_PORT must be an integer in 1-65535");
  }
  return port;
}

function resolveGatewayHttpOrigin(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const value = String(raw).trim();
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("SOVREL_MOBILE_GATEWAY_HTTP_ORIGIN must be an https URL or loopback http origin");
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "::1" || url.hostname === "[::1]";
  if (
    !url.hostname ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/" && url.pathname !== "")
  ) {
    throw new Error("SOVREL_MOBILE_GATEWAY_HTTP_ORIGIN must be an https URL or loopback http origin");
  }
  return url.origin;
}

const SSH_HOST_KEY_ALGORITHMS = new Set([
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "rsa-sha2-512",
  "rsa-sha2-256",
]);

function resolveSshHostKeyAlgorithm(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const value = String(raw).trim();
  if (!SSH_HOST_KEY_ALGORITHMS.has(value)) {
    throw new Error(
      "SOVREL_MOBILE_SSH_HOST_KEY_ALGORITHM must be a supported SSH Host Key algorithm",
    );
  }
  return value;
}

function resolveDemoPreviewEnabled(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return false;
  const value = String(raw).trim();
  if (value !== "1") {
    throw new Error("SOVREL_MOBILE_DEMO_PREVIEW must be unset or exactly 1");
  }
  return true;
}

module.exports = ({ config }) => {
  if (String(appJson.expo?.version ?? "") !== packageJson.version) {
    throw new Error(
      `mobile/app.json version (${appJson.expo?.version}) must match mobile/package.json (${packageJson.version})`,
    );
  }
  const base = config && config.name ? config : appJson.expo;
  const version = resolveVersion(process.env.SOVREL_MOBILE_VERSION);
  const buildNumber = resolveBuildNumber(
    process.env.SOVREL_MOBILE_BUILD_NUMBER ?? base.ios?.buildNumber,
  );
  const gatewayHttpPort = resolveGatewayHttpPort(
    process.env.SOVREL_MOBILE_GATEWAY_HTTP_PORT,
  );
  const gatewayHttpOrigin = resolveGatewayHttpOrigin(
    process.env.SOVREL_MOBILE_GATEWAY_HTTP_ORIGIN,
  );
  const sshHostKeyAlgorithm = resolveSshHostKeyAlgorithm(
    process.env.SOVREL_MOBILE_SSH_HOST_KEY_ALGORITHM,
  );
  const demoPreviewEnabled = resolveDemoPreviewEnabled(
    process.env.SOVREL_MOBILE_DEMO_PREVIEW,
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
    extra: {
      ...(base.extra || {}),
      ...(gatewayHttpPort === undefined ? {} : { gatewayHttpPort }),
      ...(gatewayHttpOrigin === undefined ? {} : { gatewayHttpOrigin }),
      ...(sshHostKeyAlgorithm === undefined ? {} : { sshHostKeyAlgorithm }),
      demoPreviewEnabled,
    },
    plugins,
  };
};

module.exports.resolveBuildNumber = resolveBuildNumber;
module.exports.resolveVersion = resolveVersion;
module.exports.resolveGatewayHttpPort = resolveGatewayHttpPort;
module.exports.resolveGatewayHttpOrigin = resolveGatewayHttpOrigin;
module.exports.resolveSshHostKeyAlgorithm = resolveSshHostKeyAlgorithm;
module.exports.resolveDemoPreviewEnabled = resolveDemoPreviewEnabled;
