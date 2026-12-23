const ENV_NAME = "SOVREL_MOBILE_DEMO_PREVIEW";

function resolveDemoPreviewEnabled(raw) {
  if (raw === undefined || raw === null || raw === "") return false;
  if (raw !== "1") {
    throw new Error(`${ENV_NAME} must be unset, empty, or exactly "1"`);
  }
  return true;
}

module.exports = {
  ENV_NAME,
  resolveDemoPreviewEnabled,
};
