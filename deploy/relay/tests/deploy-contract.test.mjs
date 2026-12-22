import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const deployDir = path.resolve(here, "..");

function read(name) {
  return readFileSync(path.join(deployDir, name), "utf8");
}

function runNode(args) {
  return spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
}

function protectTestFile(filePath) {
  if (process.platform !== "win32") {
    chmodSync(filePath, 0o600);
    return;
  }
  const script =
    "$ErrorActionPreference='Stop';" +
    "$user=[Security.Principal.WindowsIdentity]::GetCurrent().Name;" +
    "& icacls.exe $env:SOVREL_TEST_FILE /inheritance:r " +
    "/grant:r \"${user}:(M)\" /grant:r 'SYSTEM:(F)' " +
    "/grant:r 'BUILTIN\\Administrators:(F)' | Out-Null";
  const result = spawnSync(
    "pwsh",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, SOVREL_TEST_FILE: filePath },
      encoding: "utf8",
      windowsHide: true,
    },
  );
  assert.equal(result.status, 0, result.stderr);
}

test("container recipe is multi-stage, non-root and environment-secret free", () => {
  const dockerfile = read("Dockerfile");
  assert.match(dockerfile, /FROM .* AS build/);
  assert.match(dockerfile, /FROM .* AS runtime/);
  assert.match(
    dockerfile,
    /ARG NODE_IMAGE=node:22-bookworm-slim@sha256:[a-f0-9]{64}/,
    "base image must be pinned by digest",
  );
  assert.match(dockerfile, /ARG RELAY_REVISION/);
  assert.match(dockerfile, /org\.opencontainers\.image\.revision="\$\{RELAY_REVISION\}"/);
  assert.match(dockerfile, /USER node/);
  assert.match(dockerfile, /npm ci --omit=dev/);
  assert.doesNotMatch(dockerfile, /:latest\b/);
  assert.doesNotMatch(dockerfile, /ARG .*TOKEN|ENV .*TOKEN|ARG .*SECRET|ENV .*SECRET/);
  const ignore = read("Dockerfile.dockerignore").split(/\r?\n/u);
  for (const pattern of [
    ".git",
    ".npmrc",
    ".env",
    ".env.*",
    "*.pem",
    "*.key",
    "*.p12",
    "*.pfx",
    "*.jks",
    "*.secret",
    "secrets",
    "keys",
    "certificates",
  ]) {
    assert.ok(ignore.includes(pattern), `Dockerfile.dockerignore is missing ${pattern}`);
  }
});

test("compose enables read-only least privilege and mounts only config and TLS", () => {
  const compose = read("compose.yaml");
  for (const required of [
    "node:22-bookworm-slim@sha256:",
    "RELAY_REVISION: ${RELAY_REVISION:-local}",
    "read_only: true",
    "cap_drop:",
    "ALL",
    "no-new-privileges:true",
    "/tmp:rw,noexec,nosuid,nodev,size=16m",
    "pids_limit: 128",
    "mem_limit: 256m",
    "NODE_ENV: production",
    "/config",
    "/run/secrets/sovrel-relay/tls",
    "read_only: true",
    "dist/src/healthcheck.js",
    "driver: json-file",
    'max-size: "10m"',
    'max-file: "3"',
  ]) {
    assert.ok(compose.includes(required), `compose is missing ${required}`);
  }
  assert.doesNotMatch(compose, /privileged:\s*true/);
  assert.doesNotMatch(compose, /docker\.sock/);
  assert.doesNotMatch(compose, /TOKEN|PRIVATE_KEY|PASSWORD/);
});

test("example configs contain placeholders rather than credentials", () => {
  const example = read("config.example.json");
  assert.match(example, /REPLACE_WITH_OUTPUT_FROM_RELAY_ROUTE_SCRIPT/);
  assert.doesNotMatch(example, /Bearer\s+[A-Za-z0-9]/);
  const env = read("relay.env.example");
  assert.doesNotMatch(env, /TOKEN=|SECRET=|PASSWORD=/);
  assert.match(env, /RELAY_NODE_IMAGE=node:22-bookworm-slim@sha256:[a-f0-9]{64}/);
  assert.match(env, /RELAY_CONFIG_DIR=\/etc\/sovrel-relay\/config/);
  assert.match(env, /RELAY_TLS_DIR=\/etc\/sovrel-relay\/tls/);
  assert.match(read("Caddyfile.example"), /reverse_proxy 127\.0\.0\.1:8787/);
  assert.match(read("Caddyfile.example"), /log \{\s*output discard\s*\}/s);
  assert.doesNotMatch(read("Caddyfile.example"), /output off/u);
  const nginx = read("nginx.conf.example");
  assert.match(nginx, /proxy_set_header Upgrade/);
  assert.match(nginx, /proxy_buffering off/);
  assert.match(nginx, /access_log off;/);
  const service = read("sovrel-relay.service.example");
  assert.match(service, /RELAY_CONFIG_FILE=\/etc\/sovrel-relay\/config\/relay\.json/);
});

test("gateway-control Compose overlay mounts only the dedicated control secret", () => {
  const overlay = read("compose.gateway-control.yaml");
  assert.match(overlay, /\$\{RELAY_CONTROL_SECRET_FILE:\?/);
  assert.match(overlay, /target: \/run\/secrets\/sovrel-relay\/gateway-control\.key/);
  assert.match(overlay, /read_only: true/);
  const docs = readFileSync(path.join(root, "docs", "relay", "self-hosting.md"), "utf8");
  assert.match(docs, /compose\.gateway-control\.yaml/);
  assert.match(docs, /RELAY_CONTROL_SECRET_FILE/);
});

test("route generator emits matching hashes and distinct secrets without writing files", () => {
  const result = runNode([
    "scripts/relay-route.mjs",
    "--route-id",
    "route_deploy_contract_012345",
  ]);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  const { gatewayToken, mobileToken } = output.joinCredentials;
  assert.notEqual(gatewayToken, mobileToken);
  assert.equal(
    createHash("sha256").update(gatewayToken).digest("hex"),
    output.routeEntry.gatewayCredentialSha256,
  );
  assert.equal(
    createHash("sha256").update(mobileToken).digest("hex"),
    output.routeEntry.mobileCredentialSha256,
  );
  assert.equal(JSON.stringify(output.routeEntry).includes(gatewayToken), false);
  assert.equal(JSON.stringify(output.routeEntry).includes(mobileToken), false);
});

test("config CLI validates generated config and redacts secrets and route id", () => {
  assert.ok(
    existsSync(path.join(root, "relay", "dist", "src", "selfHostConfig.js")),
    "build relay first with `npm --prefix relay run build`",
  );
  const route = runNode([
    "scripts/relay-route.mjs",
    "--route-id",
    "route_cli_contract_0123456789",
  ]);
  assert.equal(route.status, 0, route.stderr);
  const parsedRoute = JSON.parse(route.stdout);
  const config = {
    schemaVersion: 1,
    listen: {
      host: "0.0.0.0",
      port: 8787,
      tls: {
        certFile: "/run/secrets/sovrel-relay/tls/fullchain.pem",
        keyFile: "/run/secrets/sovrel-relay/tls/privkey.pem",
      },
    },
    routes: [parsedRoute.routeEntry],
    push: { mode: "disabled" },
  };
  const dir = mkdtempSync(path.join(tmpdir(), "relay-deploy-cli-"));
  try {
    const configFile = path.join(dir, "relay.json");
    writeFileSync(configFile, JSON.stringify(config), "utf8");
    const validation = runNode([
      "scripts/relay-config.mjs",
      "summary",
      "--config",
      configFile,
    ]);
    assert.equal(validation.status, 0, validation.stderr);
    const output = JSON.parse(validation.stdout);
    assert.equal(output.ok, true);
    assert.equal(output.summary.routes.active, 1);
    assert.equal(output.summary.push.availability, "unavailable");
    const encoded = JSON.stringify(output);
    assert.equal(encoded.includes(parsedRoute.routeEntry.routeId), false);
    assert.equal(encoded.includes(parsedRoute.routeEntry.gatewayCredentialSha256), false);
    assert.equal(encoded.includes(parsedRoute.joinCredentials.gatewayToken), false);
    assert.equal(encoded.includes("/run/secrets"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config CLI file checks report readability and key mode without paths", () => {
  assert.ok(
    existsSync(path.join(root, "relay", "dist", "src", "selfHostConfig.js")),
    "build relay first with `npm --prefix relay run build`",
  );
  const dir = mkdtempSync(path.join(tmpdir(), "relay-deploy-files-"));
  try {
    const certFile = path.join(dir, "fullchain.pem");
    const keyFile = path.join(dir, "privkey.pem");
    writeFileSync(certFile, "test certificate placeholder", "utf8");
    writeFileSync(keyFile, "test private key placeholder", "utf8");
    const route = runNode([
      "scripts/relay-route.mjs",
      "--route-id",
      "route_file_check_0123456789",
    ]);
    assert.equal(route.status, 0, route.stderr);
    const parsedRoute = JSON.parse(route.stdout);
    const configFile = path.join(dir, "relay.json");
    writeFileSync(
      configFile,
      JSON.stringify({
        schemaVersion: 1,
        listen: {
          host: "0.0.0.0",
          port: 8787,
          tls: { certFile, keyFile },
        },
        routes: [parsedRoute.routeEntry],
        push: { mode: "disabled" },
      }),
      "utf8",
    );
    if (process.platform !== "win32") {
      chmodSync(keyFile, 0o644);
      const rejected = runNode([
        "scripts/relay-config.mjs",
        "summary",
        "--config",
        configFile,
        "--check-files",
      ]);
      assert.notEqual(rejected.status, 0);
      const rejectedOutput = JSON.parse(rejected.stdout);
      assert.equal(rejectedOutput.ok, false);
      assert.equal(rejectedOutput.tlsPrivateKeyProtected, false);
      assert.equal(JSON.stringify(rejectedOutput).includes(keyFile), false);
    }
    protectTestFile(keyFile);
    const checked = runNode([
      "scripts/relay-config.mjs",
      "summary",
      "--config",
      configFile,
      "--check-files",
    ]);
    assert.equal(checked.status, 0, checked.stderr);
    const output = JSON.parse(checked.stdout);
    assert.equal(output.ok, true);
    assert.equal(output.tlsFilesReadable, true);
    assert.equal(output.tlsPrivateKeyProtected, true);
    assert.equal(JSON.stringify(output).includes(dir), false);
    assert.equal(JSON.stringify(output).includes(keyFile), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("diagnostic redaction removes credentials, hashes, PEM bodies and private paths", async () => {
  const { redactDiagnosticText } = await import("../../../scripts/relay-diagnostics.mjs");
  const routeId = "route_diagnostic_contract_0123456789";
  const hash = "a".repeat(64);
  const token = "diagnostic-token-material-0123456789abcdef";
  const secretPath = "/private/sovrel-relay/tls/privkey.pem";
  const raw = [
    `route=${routeId}`,
    `hash=${hash}`,
    `token=${token}`,
    `path=${secretPath}`,
    "Authorization: Bearer bearer-diagnostic-material",
    "https://user:password@relay.example.test/relay?token=query-diagnostic-material",
    "x-sovrel-relay-signature: signature-diagnostic-material",
    "-----BEGIN PRIVATE KEY-----",
    "pem-diagnostic-material",
    "-----END PRIVATE KEY-----",
  ].join("\n");
  const redacted = redactDiagnosticText(raw, [routeId, hash, token, secretPath]);
  for (const forbidden of [
    routeId,
    hash,
    token,
    secretPath,
    "bearer-diagnostic-material",
    "password@",
    "query-diagnostic-material",
    "signature-diagnostic-material",
    "pem-diagnostic-material",
  ]) {
    assert.equal(redacted.includes(forbidden), false, `redaction leaked ${forbidden}`);
  }
  assert.match(redacted, /\[REDACTED_PEM\]/);
});

test("protected secret and private-key policy fails closed on unsafe Unix metadata", async () => {
  assert.ok(
    existsSync(path.join(root, "relay", "dist", "src", "protectedFile.js")),
    "build relay first with `npm --prefix relay run build`",
  );
  const { validateProtectedFileMetadata } = await import(
    "../../../relay/dist/src/protectedFile.js"
  );
  const valid = {
    platform: "linux",
    isSymbolicLink: false,
    isFile: true,
    size: 32,
    mode: 0o600,
    uid: 1000,
    gid: 1000,
    expectedUid: 1000,
    expectedGid: 1000,
    allowedGids: [1000],
    minBytes: 1,
    maxBytes: 4096,
  };
  assert.equal(validateProtectedFileMetadata(valid), true);
  assert.equal(validateProtectedFileMetadata({ ...valid, mode: 0o400 }), true);
  assert.equal(validateProtectedFileMetadata({ ...valid, mode: 0o440 }), true);
  assert.equal(validateProtectedFileMetadata({ ...valid, uid: 0 }), true);
  assert.equal(validateProtectedFileMetadata({ ...valid, isSymbolicLink: true }), false);
  assert.equal(validateProtectedFileMetadata({ ...valid, isFile: false }), false);
  assert.equal(validateProtectedFileMetadata({ ...valid, size: 0 }), false);
  assert.equal(validateProtectedFileMetadata({ ...valid, size: 4097 }), false);
  assert.equal(validateProtectedFileMetadata({ ...valid, mode: 0o644 }), false);
  assert.equal(validateProtectedFileMetadata({ ...valid, mode: 0o660 }), false);
  assert.equal(validateProtectedFileMetadata({ ...valid, mode: 0o700 }), false);
  assert.equal(validateProtectedFileMetadata({ ...valid, mode: 0o4600 }), false);
  assert.equal(validateProtectedFileMetadata({ ...valid, mode: 0o2400 }), false);
  assert.equal(validateProtectedFileMetadata({ ...valid, mode: 0o440, gid: 2000 }), false);
  assert.equal(validateProtectedFileMetadata({ ...valid, uid: 2000 }), false);
  assert.equal(
    validateProtectedFileMetadata({ ...valid, platform: "win32", aclProtected: false }),
    false,
  );
  assert.equal(
    validateProtectedFileMetadata({ ...valid, platform: "win32", aclProtected: true }),
    true,
  );
});

test("self-host and public loaders route private keys through protected file reads", () => {
  const selfHostMain = readFileSync(path.join(root, "relay", "src", "main.ts"), "utf8");
  assert.match(
    selfHostMain,
    /readTlsFile\(config\.listen\.tls\.keyFile, "listen\.tls\.keyFile", true\)/,
  );
  const publicConfig = readFileSync(
    path.join(root, "relay", "src", "ops", "publicConfig.ts"),
    "utf8",
  );
  assert.match(publicConfig, /requireProtected: true/);
  assert.match(publicConfig, /read\(files\.keyFile, `\$\{field\}\.keyFile`, true\)/);
  assert.match(publicConfig, /fstatSync\(fd, \{ bigint: true \}\)/);
  assert.match(publicConfig, /windowsFileAclIsProtectedForHandle/);
  const protectedFile = readFileSync(
    path.join(root, "relay", "src", "protectedFile.ts"),
    "utf8",
  );
  assert.match(protectedFile, /O_NOFOLLOW/);
  assert.match(protectedFile, /fstatSync\(fd, \{ bigint: true \}\)/);
  assert.match(protectedFile, /windowsFileAclIsProtectedForHandle/);
  const windowsFileAcl = readFileSync(
    path.join(root, "relay", "src", "windowsFileAcl.ts"),
    "utf8",
  );
  assert.match(windowsFileAcl, /\[System\.IO\.FileShare\]::Read/);
  assert.match(windowsFileAcl, /GetAccessControl\(\$stream\)/);
  assert.match(windowsFileAcl, /file queryfileid/);
  assert.match(windowsFileAcl, /windowsFileAclMatchesIdentity/);
  const controlSecret = readFileSync(
    path.join(root, "relay", "src", "controlSecret.ts"),
    "utf8",
  );
  assert.match(controlSecret, /\(input\.mode & 0o7777\) === 0o600/);
  assert.match(controlSecret, /windowsFileAclIsProtectedForHandle/);
  const serverControlAuth = readFileSync(
    path.join(root, "server", "src", "mobile", "relay", "controlAuth.ts"),
    "utf8",
  );
  assert.match(serverControlAuth, /\(input\.mode & 0o7777\) === 0o600/);
  assert.match(serverControlAuth, /\[System\.IO\.FileShare\]::Read/);
  assert.match(serverControlAuth, /windowsFileAclIsProtectedForHandle/);
  const startupConfig = readFileSync(
    path.join(root, "relay", "src", "startupConfig.ts"),
    "utf8",
  );
  assert.match(startupConfig, /RELAY_CONFIG_FILE is required in production or container mode/);
  assert.match(startupConfig, /legacy development route grants accept hashed credentials only/);
  const mainSource = readFileSync(
    path.join(root, "relay", "src", "main.ts"),
    "utf8",
  );
  assert.match(mainSource, /resolveStartupMode\(env\)/);
  assert.doesNotMatch(mainSource, /readFileSync\(/);
});

test("self-host acceptance and diagnostics entrypoints are documented", () => {
  const acceptance = readFileSync(
    path.join(root, "scripts", "relay-self-host-acceptance.mjs"),
    "utf8",
  );
  assert.match(acceptance, /publicNetworkUsed: false/);
  assert.match(acceptance, /productionTouched: false/);
  assert.match(acceptance, /bindAddress: HOST/);
  assert.match(acceptance, /assertNoForbidden\(rawLogText/);
  assert.match(acceptance, /assertNoForbidden\(dockerConfig/);
  assert.match(acceptance, /findSecretLikeBuildFiles/);
  assert.match(acceptance, /selfTestRedactor/);
  const docs = readFileSync(path.join(root, "docs", "relay", "self-hosting.md"), "utf8");
  assert.match(docs, /node scripts\/relay-self-host-acceptance\.mjs/);
  assert.match(docs, /node scripts\/relay-diagnostics\.mjs/);
  assert.match(docs, /docker compose .*up -d --no-build/s);
  assert.match(docs, /回滚/);
  assert.match(docs, /日志脱敏/);
});
