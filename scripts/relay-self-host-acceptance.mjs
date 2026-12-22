#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  chownSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  AcceptanceError,
  containerAppMetadata,
  findSecretLikeBuildFiles,
  requireSuccessful,
} from "./relay-acceptance-common.mjs";
import {
  expectRejectedJoin,
  forwardRoundTrip,
  generateCertificate,
  httpsJson,
  pemBody,
  tlsProbe,
} from "./relay-acceptance-transport.mjs";
import { redactDiagnosticText } from "./relay-diagnostics.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_NODE_IMAGE =
  "node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e";
const HOST = "127.0.0.1";
const CONTAINER_PORT = 8787;
const sensitiveValues = [];

function safeText(value) {
  return redactDiagnosticText(String(value), sensitiveValues);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    env: options.env ?? process.env,
    encoding: "utf8",
    timeout: options.timeout ?? 180_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) {
    throw new AcceptanceError(`${command} could not start: ${safeText(result.error.message)}`);
  }
  if (result.status !== 0 && !options.allowFailure) {
    const output = safeText(`${result.stderr ?? ""}\n${result.stdout ?? ""}`)
      .trim()
      .split(/\r?\n/)
      .slice(-8)
      .join(" | ")
      .slice(0, 900);
    throw new AcceptanceError(
      `${command} ${args[0] ?? ""} exited ${result.status ?? "without status"}${output ? `: ${output}` : ""}`,
    );
  }
  return result;
}

function copyPackage(sourceDir, destinationDir) {
  mkdirSync(destinationDir, { recursive: true });
  for (const file of ["package.json", "package-lock.json", "tsconfig.json"]) {
    copyFileSync(path.join(sourceDir, file), path.join(destinationDir, file));
  }
  cpSync(path.join(sourceDir, "src"), path.join(destinationDir, "src"), { recursive: true });
}

function prepareSourcePackage(workDir) {
  const relayDir = path.join(workDir, "source", "relay");
  const deployDir = path.join(workDir, "source", "deploy", "relay");
  copyPackage(path.join(root, "relay"), relayDir);
  mkdirSync(deployDir, { recursive: true });
  for (const file of [
    "Dockerfile",
    "Dockerfile.dockerignore",
    "compose.yaml",
    "compose.gateway-control.yaml",
    "config.example.json",
    "relay.env.example",
  ]) {
    copyFileSync(path.join(root, "deploy", "relay", file), path.join(deployDir, file));
  }
  return {
    composeFile: path.join(deployDir, "compose.yaml"),
    gatewayControlCompose: path.join(deployDir, "compose.gateway-control.yaml"),
  };
}

function deriveOwnership() {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const gid = typeof process.getgid === "function" ? process.getgid() : null;
  if (uid === 0 && gid !== null) {
    return { canChown: true, uid: 1000, gid: 1000 };
  }
  if (uid === null || uid === 1000) return { canChown: false, uid: 1000, gid: 1000 };
  throw new AcceptanceError(
    "run the acceptance harness as root or UID 1000 so the node UID 1000 container can read protected bind files",
  );
}

function applyFileAccess(target, mode, ownership) {
  chmodSync(target, mode);
  if (ownership.canChown) chownSync(target, ownership.uid, ownership.gid);
}

function installCertificate(generated, tlsDir, ownership) {
  const certTarget = path.join(tlsDir, "fullchain.pem");
  const keyTarget = path.join(tlsDir, "privkey.pem");
  const certNew = `${certTarget}.new`;
  const keyNew = `${keyTarget}.new`;
  copyFileSync(generated.certFile, certNew);
  copyFileSync(generated.keyFile, keyNew);
  applyFileAccess(certNew, 0o444, ownership);
  applyFileAccess(keyNew, 0o440, ownership);
  renameSync(certNew, certTarget);
  renameSync(keyNew, keyTarget);
  return { certTarget, keyTarget };
}

async function freeLoopbackPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, HOST, resolve);
  });
  const address = server.address();
  requireSuccessful(address && typeof address === "object", "could not reserve a loopback port");
  const port = address.port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function writeEnvFile(envFile, values) {
  writeFileSync(
    envFile,
    `${Object.entries(values)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n")}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  chmodSync(envFile, 0o600);
}

function makeCompose(composeFile, envFile, project) {
  const prefix = ["compose", "-f", composeFile, "--env-file", envFile, "-p", project];
  return {
    run(args, options = {}) {
      return run("docker", [...prefix, ...args], options);
    },
  };
}

async function inspectContainer(containerId) {
  const result = run("docker", ["inspect", containerId]);
  const parsed = JSON.parse(result.stdout);
  requireSuccessful(Array.isArray(parsed) && parsed.length === 1, "container inspect shape was invalid");
  return parsed[0];
}

async function waitFor(label, probe, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await probe();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await delay(750);
  }
  throw new AcceptanceError(
    `${label} did not complete in time${lastError ? `: ${safeText(lastError.message ?? "")}` : ""}`,
  );
}

async function waitHealthy(compose, port, ca) {
  await waitFor("readiness endpoint", async () => {
    const response = await httpsJson(port, ca, "/readyz");
    return response.statusCode === 200 && response.body.ready === true;
  });
  const containerId = compose.run(["ps", "-q", "relay"]).stdout.trim();
  requireSuccessful(/^[a-f0-9]{64}$/u.test(containerId), "compose did not return one Relay container ID");
  const info = await waitFor("container health", async () => {
    const candidate = await inspectContainer(containerId);
    return candidate.State?.Health?.Status === "healthy" ? candidate : null;
  });
  return { containerId, info };
}

function assertHardening(info) {
  requireSuccessful(info.Config?.User === "node", "container did not run as the node user");
  requireSuccessful(info.HostConfig?.ReadonlyRootfs === true, "container root filesystem was writable");
  requireSuccessful(
    Array.isArray(info.HostConfig?.CapDrop) && info.HostConfig.CapDrop.includes("ALL"),
    "container retained Linux capabilities",
  );
  requireSuccessful(
    Array.isArray(info.HostConfig?.SecurityOpt) &&
      info.HostConfig.SecurityOpt.includes("no-new-privileges:true"),
    "container did not enable no-new-privileges",
  );
  requireSuccessful(info.HostConfig?.PidsLimit === 128, "container pids limit did not match Compose");
  requireSuccessful(info.HostConfig?.Memory === 256 * 1024 * 1024, "container memory limit did not match Compose");
  requireSuccessful(info.HostConfig?.NanoCpus === 1_000_000_000, "container CPU limit did not match Compose");
  const mounts = Array.isArray(info.Mounts) ? info.Mounts : [];
  for (const destination of ["/config", "/run/secrets/sovrel-relay/tls"]) {
    const mount = mounts.find((entry) => entry.Destination === destination);
    requireSuccessful(mount?.RW === false, `mount ${destination} was not read-only`);
  }
  requireSuccessful(
    mounts.every((entry) => !String(entry.Source ?? "").includes("docker.sock")),
    "container mounted a Docker socket",
  );
  const logConfig = info.HostConfig?.LogConfig?.Config ?? {};
  requireSuccessful(info.HostConfig?.LogConfig?.Type === "json-file", "container log driver was not json-file");
  requireSuccessful(logConfig["max-size"] === "10m" && logConfig["max-file"] === "3", "log rotation was not configured");
  return info.State?.Health?.Status === "healthy";
}

function imageRevision(imageRef) {
  const result = run("docker", ["image", "inspect", imageRef]);
  const parsed = JSON.parse(result.stdout);
  requireSuccessful(Array.isArray(parsed) && parsed.length === 1, "image inspect shape was invalid");
  return {
    id: parsed[0].Id,
    revision: parsed[0].Config?.Labels?.["org.opencontainers.image.revision"] ?? null,
  };
}

function assertNoForbidden(text, forbidden, label) {
  const matches = forbidden.filter((entry) => text.includes(entry.value));
  requireSuccessful(
    matches.length === 0,
    `${label} contained forbidden material (${matches.map((entry) => entry.label).join(",")})`,
  );
}

function selfTestRedactor() {
  const fake = {
    token: "fake-join-token-material-0123456789abcdef",
    route: "route_redactor_self_test_0123456789",
    hash: createHash("sha256").update("fake-redactor-digest").digest("hex"),
    path: "/temporary/private/relay/config.json",
  };
  const input = [
    `route=${fake.route}`,
    `hash=${fake.hash}`,
    `token=${fake.token}`,
    `path=${fake.path}`,
    "Authorization: Bearer another-fake-secret",
    "https://user:password@example.test/relay?token=query-fake-secret",
    "-----BEGIN PRIVATE KEY-----",
    "fake-pem-material",
    "-----END PRIVATE KEY-----",
  ].join("\n");
  const output = redactDiagnosticText(input, [fake.route, fake.hash, fake.token, fake.path]);
  for (const value of [
    fake.route,
    fake.hash,
    fake.token,
    fake.path,
    "another-fake-secret",
    "query-fake-secret",
    "fake-pem-material",
  ]) {
    requireSuccessful(!output.includes(value), "diagnostic redactor self-test leaked a synthetic value");
  }
  return { ok: true, cases: 7 };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      [
        "Runs a destructive-only-to-its-own temporary project Relay acceptance deployment.",
        "usage: node scripts/relay-self-host-acceptance.mjs",
        "prerequisites: Linux/root or UID 1000, Docker + Compose v2, OpenSSL, built relay/.",
        "optional: RELAY_ACCEPTANCE_NODE_IMAGE=<registry>/node:<tag-or-digest>",
        "",
      ].join("\n"),
    );
    return;
  }
  if (args.length > 0) throw new AcceptanceError("this harness accepts no positional arguments");
  requireSuccessful(
    existsSync(path.join(root, "relay", "dist", "src", "selfHostConfig.js")),
    "build relay first with `npm --prefix relay ci && npm --prefix relay run build`",
  );
  const ownership = deriveOwnership();
  const runId = randomBytes(5).toString("hex");
  const project = `sovrel-relay-accept-${runId}`;
  const imageBase = `sovrel-relay-accept:${runId}`;
  const workDir = mkdtempSync(path.join(os.tmpdir(), "sovrel-relay-acceptance-"));
  const temporaryBase = path.resolve(os.tmpdir());
  sensitiveValues.push(workDir, path.resolve(root));

  let compose;
  let envFile;
  let composeFile;
  let imageV1;
  let imageV2;
  let report;
  let failure;
  const stages = {};
  const lifecycleLogSegments = [];

  try {
    const source = prepareSourcePackage(workDir);
    const secretLikeBuildFiles = findSecretLikeBuildFiles(path.join(workDir, "source"));
    requireSuccessful(
      secretLikeBuildFiles.length === 0,
      "copied build source contained secret-like filenames",
    );
    stages.buildSourceHygiene = {
      ok: true,
      secretLikeFiles: 0,
    };
    composeFile = source.composeFile;
    const runtimeDir = path.join(workDir, "runtime");
    const configDir = path.join(runtimeDir, "config");
    const tlsDir = path.join(runtimeDir, "tls");
    const generatedDir = path.join(workDir, "generated");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(tlsDir, { recursive: true });
    mkdirSync(generatedDir, { recursive: true });
    for (const dir of [configDir, tlsDir, generatedDir]) {
      chmodSync(dir, 0o750);
      if (ownership.canChown) chownSync(dir, ownership.uid, ownership.gid);
    }
    sensitiveValues.push(runtimeDir, configDir, tlsDir, generatedDir);
    envFile = path.join(runtimeDir, "relay.env");
    sensitiveValues.push(envFile, composeFile, source.gatewayControlCompose);

    const dockerVersion = run("docker", ["version", "--format", "{{.Server.Version}}"]).stdout.trim();
    const composeVersion = run("docker", ["compose", "version", "--short"]).stdout.trim();
    const gitRevision = run("git", ["rev-parse", "HEAD"], { allowFailure: true });
    const gitCommit =
      gitRevision.status === 0 ? gitRevision.stdout.trim() || "unknown" : "unknown";
    const gitStatus = run("git", ["status", "--porcelain"], { allowFailure: true });
    const workingTreeClean =
      gitStatus.status === 0 ? gitStatus.stdout.trim() === "" : null;

    const initialCertificate = generateCertificate(workDir, "initial", run);
    const installed = installCertificate(initialCertificate, tlsDir, ownership);
    const configFile = path.join(configDir, "relay.json");
    sensitiveValues.push(configFile, installed.certTarget, installed.keyTarget);

    const routeId = `route_accept_${runId}${randomBytes(6).toString("hex")}`;
    const generatedRoute = JSON.parse(
      run(process.execPath, [
        path.join(root, "scripts", "relay-route.mjs"),
        "--route-id",
        routeId,
        "--credential-mode",
        "reusable",
      ]).stdout,
    );
    const route = {
      routeId,
      gatewayToken: generatedRoute.joinCredentials.gatewayToken,
      mobileToken: generatedRoute.joinCredentials.mobileToken,
      gatewayHash: generatedRoute.routeEntry.gatewayCredentialSha256,
      mobileHash: generatedRoute.routeEntry.mobileCredentialSha256,
    };
    sensitiveValues.push(route.routeId, route.gatewayToken, route.mobileToken, route.gatewayHash, route.mobileHash);

    const config = {
      schemaVersion: 1,
      listen: {
        host: "0.0.0.0",
        port: CONTAINER_PORT,
        tls: {
          certFile: "/run/secrets/sovrel-relay/tls/fullchain.pem",
          keyFile: "/run/secrets/sovrel-relay/tls/privkey.pem",
        },
        allowInsecureLoopback: false,
      },
      routes: [generatedRoute.routeEntry],
      push: { mode: "disabled" },
      logging: { level: "info" },
    };
    writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    applyFileAccess(configFile, 0o640, ownership);

    const port = await freeLoopbackPort();
    const baseImage = process.env.RELAY_ACCEPTANCE_NODE_IMAGE?.trim() || DEFAULT_NODE_IMAGE;
    const envValues = (image, revision) => ({
      RELAY_NODE_IMAGE: baseImage,
      RELAY_IMAGE: image,
      RELAY_REVISION: revision,
      RELAY_BIND_ADDRESS: HOST,
      RELAY_PORT: String(port),
      RELAY_CONFIG_DIR: configDir,
      RELAY_TLS_DIR: tlsDir,
    });
    imageV1 = `${imageBase}-v1`;
    imageV2 = `${imageBase}-v2`;
    writeEnvFile(envFile, envValues(imageV1, "acceptance-v1"));
    compose = makeCompose(composeFile, envFile, project);
    const overlaySecret = path.join(runtimeDir, "gateway-control.key");
    writeFileSync(overlaySecret, randomBytes(32).toString("base64"), { mode: 0o600 });
    applyFileAccess(overlaySecret, 0o600, ownership);
    sensitiveValues.push(overlaySecret);
    const overlayConfig = JSON.parse(
      run(
        "docker",
        [
          "compose",
          "-f",
          composeFile,
          "-f",
          source.gatewayControlCompose,
          "--env-file",
          envFile,
          "-p",
          project,
          "config",
          "--format",
          "json",
        ],
        { env: { ...process.env, RELAY_CONTROL_SECRET_FILE: overlaySecret } },
      ).stdout,
    );
    const overlayMounts = overlayConfig.services?.relay?.volumes ?? [];
    const controlMount = overlayMounts.find(
      (entry) => entry.target === "/run/secrets/sovrel-relay/gateway-control.key",
    );
    requireSuccessful(
      overlayMounts.length === 3 && controlMount?.read_only === true,
      "gateway-control Compose overlay did not add one isolated read-only mount",
    );
    stages.gatewayControlOverlay = {
      ok: true,
      mountCount: overlayMounts.length,
      readOnly: true,
    };

    compose.run(["build", "relay"], { timeout: 300_000 });
    compose.run(["up", "-d", "--no-build", "--force-recreate"]);
    const initial = await waitHealthy(compose, port, initialCertificate.cert);
    requireSuccessful(assertHardening(initial.info), "container hardening assertions failed");
    const initialImage = imageRevision(imageV1);
    requireSuccessful(initialImage.revision === "acceptance-v1", "initial image revision label was missing");
    const identity = compose.run(["exec", "-T", "relay", "id", "-u"]).stdout.trim();
    requireSuccessful(identity === "1000", "container process UID was not 1000");
    const writeProbe = compose.run(
      [
        "exec",
        "-T",
        "relay",
        "node",
        "-e",
        "try{require('node:fs').writeFileSync('/app/.acceptance-write','x');process.exit(1)}catch(e){process.exit(e.code==='EROFS'?0:2)}",
      ],
      { allowFailure: true },
    );
    requireSuccessful(writeProbe.status === 0, "read-only root filesystem write probe failed");
    stages.blankBuildAndHardening = {
      ok: true,
      containerUser: "node",
      containerUid: 1000,
      readOnlyRootfs: true,
      readOnlyMounts: 2,
      capabilitiesDropped: true,
      limitsApplied: true,
      healthLogRotation: true,
    };

    const healthz = await httpsJson(port, initialCertificate.cert, "/healthz");
    const readyz = await httpsJson(port, initialCertificate.cert, "/readyz");
    requireSuccessful(
      healthz.statusCode === 200 && healthz.body.status === "ok",
      "healthz did not report ok",
    );
    requireSuccessful(
      readyz.statusCode === 200 &&
        readyz.body.ready === true,
      "readyz did not report ready",
    );
    const bareRelay = await httpsJson(port, initialCertificate.cert, "/relay/v1");
    requireSuccessful(bareRelay.statusCode === 404, "plain HTTP request to Relay path was not rejected");
    const tls12 = await tlsProbe(port, initialCertificate.cert, "TLSv1.2");
    const tls13 = await tlsProbe(port, initialCertificate.cert, "TLSv1.3");
    requireSuccessful(tls12.protocol === "TLSv1.2" && tls12.authorized, "TLS 1.2 validation failed");
    requireSuccessful(tls13.protocol === "TLSv1.3" && tls13.authorized, "TLS 1.3 validation failed");
    requireSuccessful(
      tls12.san.includes("DNS:localhost") && tls12.san.includes("IP Address:127.0.0.1"),
      "test certificate SAN did not match loopback endpoint",
    );
    stages.healthAndTls = {
      ok: true,
      healthz: healthz.statusCode,
      readyz: readyz.statusCode,
      httpProbe: bareRelay.statusCode,
      tlsVersions: [tls12.protocol, tls13.protocol],
      certificateChainValidated: true,
      hostnameValidated: true,
      pushAvailability: "unavailable",
    };

    await expectRejectedJoin(port, initialCertificate.cert, route.routeId, route.mobileToken);
    const outbound = Buffer.from(`opaque-outbound-${runId}-${randomBytes(8).toString("hex")}`, "utf8");
    const reply = Buffer.from(`opaque-reply-${runId}-${randomBytes(8).toString("hex")}`, "utf8");
    sensitiveValues.push(outbound.toString("utf8"), reply.toString("utf8"));
    await forwardRoundTrip(port, initialCertificate.cert, route, outbound, reply);
    stages.authorizationAndForwarding = {
      ok: true,
      invalidCredentialClose: 4001,
      gatewayAccepted: true,
      mobileAccepted: true,
      opaqueFramesUnchanged: true,
    };

    const rotationCertificate = generateCertificate(workDir, "rotation", run);
    installCertificate(rotationCertificate, tlsDir, ownership);
    const beforeRestart = initial.info;
    compose.run(["restart", "relay"]);
    const afterRestart = await waitHealthy(compose, port, rotationCertificate.cert);
    requireSuccessful(afterRestart.containerId === initial.containerId, "restart recreated the container");
    requireSuccessful(
      afterRestart.info.State.StartedAt !== beforeRestart.State.StartedAt,
      "restart did not advance container start time",
    );
    let oldCertificateRejected = false;
    try {
      await httpsJson(port, initialCertificate.cert, "/readyz");
    } catch {
      oldCertificateRejected = true;
    }
    requireSuccessful(oldCertificateRejected, "old certificate unexpectedly remained trusted after rotation");
    await forwardRoundTrip(port, rotationCertificate.cert, route, outbound, reply);
    const restartLogs = run("docker", ["logs", "--timestamps", afterRestart.containerId]);
    lifecycleLogSegments.push(`${restartLogs.stdout ?? ""}${restartLogs.stderr ?? ""}`);
    stages.restartAndCertificateRotation = {
      ok: true,
      containerPreserved: true,
      healthRestored: true,
      newCertificateAccepted: true,
      oldCertificateRejected: true,
      routingRestored: true,
    };

    writeEnvFile(envFile, envValues(imageV2, "acceptance-v2"));
    compose.run(["build", "relay"], { timeout: 300_000 });
    compose.run(["up", "-d", "--no-build", "--force-recreate"]);
    const upgraded = await waitHealthy(compose, port, rotationCertificate.cert);
    requireSuccessful(upgraded.containerId !== afterRestart.containerId, "upgrade did not replace the container");
    const upgradedImage = imageRevision(imageV2);
    requireSuccessful(upgradedImage.revision === "acceptance-v2", "upgrade image revision label was missing");
    requireSuccessful(upgradedImage.id !== initialImage.id, "upgrade reused the previous image digest");
    requireSuccessful(assertHardening(upgraded.info), "upgraded container health was unexpected");
    await forwardRoundTrip(port, rotationCertificate.cert, route, outbound, reply);
    const upgradeLogs = run("docker", ["logs", "--timestamps", upgraded.containerId]);
    lifecycleLogSegments.push(`${upgradeLogs.stdout ?? ""}${upgradeLogs.stderr ?? ""}`);
    stages.upgrade = {
      ok: true,
      containerReplaced: true,
      imageRevision: "acceptance-v2",
      imageChanged: true,
      healthRestored: true,
      routingRestored: true,
    };

    writeEnvFile(envFile, envValues(imageV1, "acceptance-v1"));
    compose.run(["up", "-d", "--no-build", "--force-recreate"]);
    const rolledBack = await waitHealthy(compose, port, rotationCertificate.cert);
    requireSuccessful(rolledBack.containerId !== upgraded.containerId, "rollback did not replace the container");
    const rolledBackImage = imageRevision(imageV1);
    requireSuccessful(rolledBackImage.revision === "acceptance-v1", "rollback image revision was wrong");
    requireSuccessful(rolledBackImage.id === initialImage.id, "rollback did not restore the original image");
    requireSuccessful(assertHardening(rolledBack.info), "rolled-back container health was unexpected");
    await forwardRoundTrip(port, rotationCertificate.cert, route, outbound, reply);
    const rollbackLogs = run("docker", ["logs", "--timestamps", rolledBack.containerId]);
    lifecycleLogSegments.push(`${rollbackLogs.stdout ?? ""}${rollbackLogs.stderr ?? ""}`);
    stages.rollback = {
      ok: true,
      containerReplaced: true,
      restoredRevision: "acceptance-v1",
      restoredImageDigest: rolledBackImage.id,
      healthRestored: true,
      routingRestored: true,
    };

    const keyFragment = pemBody(initialCertificate.key).slice(0, 32);
    const rotationKeyFragment = pemBody(rotationCertificate.key).slice(0, 32);
    const forbidden = [
      { label: "route-id", value: route.routeId },
      { label: "gateway-token", value: route.gatewayToken },
      { label: "mobile-token", value: route.mobileToken },
      { label: "gateway-hash", value: route.gatewayHash },
      { label: "mobile-hash", value: route.mobileHash },
      { label: "outbound-frame", value: outbound.toString("utf8") },
      { label: "reply-frame", value: reply.toString("utf8") },
      { label: "initial-key", value: keyFragment },
      { label: "rotation-key", value: rotationKeyFragment },
      { label: "private-key-marker", value: "BEGIN PRIVATE KEY" },
      { label: "workdir", value: workDir },
      { label: "config-path", value: configFile },
    ];
    chmodSync(installed.keyTarget, 0o644);
    let rejectedKeyStartup;
    try {
      rejectedKeyStartup = compose.run(["run", "--rm", "--no-deps", "-T", "relay"], {
        allowFailure: true,
        timeout: 60_000,
      });
    } finally {
      applyFileAccess(installed.keyTarget, 0o440, ownership);
    }
    const rejectedKeyOutput = safeText(
      `${rejectedKeyStartup.stderr ?? ""}${rejectedKeyStartup.stdout ?? ""}`,
    );
    requireSuccessful(rejectedKeyStartup.status === 1, "permissive TLS key mode did not fail startup");
    requireSuccessful(
      rejectedKeyOutput.includes('"event":"relay_startup_failed"') &&
        rejectedKeyOutput.includes('"code":"tls_file_invalid"'),
      "permissive TLS key mode did not report the stable startup failure code",
    );
    assertNoForbidden(rejectedKeyOutput, forbidden, "TLS key rejection output");
    lifecycleLogSegments.push(rejectedKeyOutput);
    stages.tlsKeyProtection = {
      ok: true,
      worldReadableKeyRejected: true,
      errorCode: "tls_file_invalid",
      outputRedacted: true,
    };

    const dockerConfig = [initial.info, upgraded.info, rolledBack.info]
      .flatMap(containerAppMetadata)
      .join("\n");
    assertNoForbidden(dockerConfig, forbidden, "container metadata");

    const rawLogText = lifecycleLogSegments.join("\n");
    const startupCount = (rawLogText.match(/"event":"relay_started"/g) ?? []).length;
    requireSuccessful(startupCount >= 4, "container logs did not contain all lifecycle starts");
    assertNoForbidden(rawLogText, forbidden, "raw container logs");
    stages.logRedaction = {
      ok: true,
      startupRecords: startupCount,
      forbiddenCategoriesChecked: forbidden.length,
      rawMatches: 0,
      metadataMatches: 0,
    };

    const diagnosticsArgs = [
      path.join(root, "scripts", "relay-diagnostics.mjs"),
      "--config",
      configFile,
      "--compose-file",
      composeFile,
      "--env-file",
      envFile,
      "--project",
      project,
      "--health-url",
      `https://127.0.0.1:${port}/readyz`,
      "--logs",
    ];
    const diagnostics = run(process.execPath, diagnosticsArgs, { timeout: 60_000 });
    const diagnosticsText = `${diagnostics.stdout ?? ""}${diagnostics.stderr ?? ""}`;
    assertNoForbidden(diagnosticsText, forbidden, "diagnostics output");
    const parsedDiagnostics = JSON.parse(diagnostics.stdout);
    requireSuccessful(parsedDiagnostics.ok === true, "diagnostics command reported failure");
    requireSuccessful(parsedDiagnostics.health?.reason === "ready", "diagnostics health was not ready");
    requireSuccessful(
      parsedDiagnostics.compose?.services?.[0]?.health === "healthy",
      "diagnostics did not report a healthy service",
    );
    requireSuccessful(
      (parsedDiagnostics.logs?.lines ?? 0) >= 1,
      "diagnostics did not include redacted current-container logs",
    );
    stages.diagnostics = {
      ok: true,
      configSummaryValidated: true,
      healthReason: parsedDiagnostics.health.reason,
      serviceHealth: parsedDiagnostics.compose.services[0].health,
      redactedLogLines: parsedDiagnostics.logs.lines,
    };
    stages.redactorSelfTest = selfTestRedactor();

    report = {
      ok: true,
      schemaVersion: 1,
      source: {
        baseCommit: gitCommit,
        workingTreeClean,
      },
      environment: {
        platform: `${os.type()} ${os.release()} ${os.arch()}`,
        node: process.version,
        docker: dockerVersion,
        compose: composeVersion,
        baseImage: process.env.RELAY_ACCEPTANCE_NODE_IMAGE?.trim() ? "operator-override" : "pinned-default",
      },
      images: {
        v1: initialImage.id,
        v2: upgradedImage.id,
        rollback: rolledBackImage.id,
      },
      bindAddress: HOST,
      publicNetworkUsed: false,
      productionTouched: false,
      stages,
      cleanup: false,
    };
  } catch (error) {
    failure = new AcceptanceError(safeText(error instanceof Error ? error.message : String(error)));
  } finally {
    let cleanupOk = true;
    if (compose) {
      try {
        const down = compose.run(["down", "--remove-orphans", "--volumes"], {
          allowFailure: true,
          timeout: 60_000,
        });
        cleanupOk = down.status === 0;
      } catch {
        cleanupOk = false;
      }
    }
    for (const image of [imageV1, imageV2]) {
      if (image) {
        const removed = run("docker", ["image", "rm", "-f", image], {
          allowFailure: true,
          timeout: 60_000,
        });
        if (removed.status !== 0) cleanupOk = false;
      }
    }
    if (
      path.dirname(path.resolve(workDir)) === temporaryBase &&
      path.basename(workDir).startsWith("sovrel-relay-acceptance-")
    ) {
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        cleanupOk = false;
      }
    } else {
      cleanupOk = false;
    }
    if (report) {
      report.cleanup = cleanupOk;
      if (!cleanupOk) report.ok = false;
    }
    if (failure && !report) {
      report = {
        ok: false,
        code: "acceptance_failed",
        message: safeText(failure.message),
        cleanup: cleanupOk,
        completedStages: Object.keys(stages),
      };
    }
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report?.ok) process.exitCode = 1;
}

main().catch((error) => {
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: false,
        code: "acceptance_failed",
        message: safeText(error instanceof Error ? error.message : String(error)),
      },
      null,
      2,
    )}\n`,
  );
  process.exitCode = 1;
});
