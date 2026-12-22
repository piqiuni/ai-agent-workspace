const { withAppBuildGradle } = require("@expo/config-plugins");

const MARKER = "// SOVREL_MOBILE_RELEASE_SIGNING_V1";
const REQUIRED_PROPERTIES = [
  "SOVREL_UPLOAD_STORE_FILE",
  "SOVREL_UPLOAD_STORE_PASSWORD",
  "SOVREL_UPLOAD_KEY_ALIAS",
  "SOVREL_UPLOAD_KEY_PASSWORD",
];

function patchAppBuildGradle(contents) {
  if (contents.includes(MARKER)) return contents;

  const propertyChecks = REQUIRED_PROPERTIES.map((name) => `project.hasProperty("${name}")`).join(
    " && ",
  );
  const helper = `${MARKER}
def sovrelReleaseSigningReady = ${propertyChecks}
def sovrelAllowUnsignedRelease = project.findProperty("SOVREL_ALLOW_UNSIGNED_RELEASE")?.toString() == "true"
tasks.configureEach { task ->
    if ((task.name == "assembleRelease" || task.name == "bundleRelease") && !sovrelReleaseSigningReady && !sovrelAllowUnsignedRelease) {
        task.doFirst {
            throw new GradleException("Release signing properties are required; set SOVREL_ALLOW_UNSIGNED_RELEASE=true only for an explicitly unsigned test candidate")
        }
    }
}
`;
  let next = contents.replace(/(^|\n)android\s*\{/, `$1${helper}\nandroid {`);
  if (next === contents) {
    throw new Error("Could not locate the android block for release signing");
  }

  const signingConfigs = /\bsigningConfigs\s*\{/;
  if (!signingConfigs.test(next)) {
    throw new Error("Could not locate signingConfigs for release signing");
  }
  next = next.replace(
    signingConfigs,
    `signingConfigs {
        release {
            if (sovrelReleaseSigningReady) {
                storeFile file(project.findProperty("SOVREL_UPLOAD_STORE_FILE").toString())
                storePassword project.findProperty("SOVREL_UPLOAD_STORE_PASSWORD").toString()
                keyAlias project.findProperty("SOVREL_UPLOAD_KEY_ALIAS").toString()
                keyPassword project.findProperty("SOVREL_UPLOAD_KEY_PASSWORD").toString()
            }
        }`,
  );

  const releaseBlock =
    /(\bbuildTypes\s*\{[\s\S]*?\brelease\s*\{)([\s\S]*?)signingConfig\s+signingConfigs\.debug/;
  if (!releaseBlock.test(next)) {
    throw new Error("Could not locate release signingConfig for release signing");
  }
  next = next.replace(
    releaseBlock,
    (_match, prefix, body) =>
      `${prefix}${body}if (sovrelReleaseSigningReady) {\n                signingConfig signingConfigs.release\n            }`,
  );
  return next;
}

function withAndroidReleaseSigning(config) {
  return withAppBuildGradle(config, (mod) => {
    mod.modResults.contents = patchAppBuildGradle(mod.modResults.contents);
    return mod;
  });
}

module.exports = withAndroidReleaseSigning;
module.exports.MARKER = MARKER;
module.exports.REQUIRED_PROPERTIES = REQUIRED_PROPERTIES;
module.exports.patchAppBuildGradle = patchAppBuildGradle;
