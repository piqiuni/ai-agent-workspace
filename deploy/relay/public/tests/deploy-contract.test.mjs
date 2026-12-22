import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../..");
const publicDir = path.resolve(here, "..");
const docsFile = path.join(root, "docs", "relay", "public-service.md");

function read(name) {
  return readFileSync(path.join(publicDir, name), "utf8");
}

function importBuilt(relativePath) {
  const absolute = path.join(root, "relay", "dist", "src", relativePath);
  assert.ok(existsSync(absolute), `build relay first with \`npm --prefix relay run build\`: ${absolute}`);
  return import(pathToFileURL(absolute).href);
}

function collectFiles(directory, excluded = new Set()) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (excluded.has(entry.name)) continue;
      files.push(...collectFiles(absolute, excluded));
    } else if (entry.isFile()) {
      files.push(absolute);
    }
  }
  return files;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("could not allocate a loopback port"));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

test("public config example follows publicConfig and fails closed on placeholders", async () => {
  const { parsePublicRelayConfig, loadPublicRelayConfig, PublicConfigError } =
    await importBuilt("ops/publicConfig.js");
  const { hashOpsAdminToken } = await importBuilt("control/validation.js");

  const exampleText = read("config.example.json");
  const example = JSON.parse(exampleText);
  assert.deepEqual(Object.keys(example).sort(), [
    "clientAddress",
    "controlPlane",
    "dataPlane",
    "limits",
    "logging",
    "maintenance",
    "policy",
    "push",
    "retention",
    "schemaVersion",
    "security",
    "stateFile",
  ]);
  assert.equal(example.schemaVersion, 1);
  assert.equal(example.dataPlane.host, "0.0.0.0");
  assert.equal(example.dataPlane.port, 8787);
  assert.equal(example.controlPlane.host, "0.0.0.0");
  assert.equal(example.controlPlane.port, 8788);
  assert.equal(example.dataPlane.allowInsecureLoopback, false);
  assert.deepEqual(example.clientAddress, { mode: "direct" });
  assert.deepEqual(example.dataPlane.tls, {
    certFile: "/run/secrets/sovrel-relay-public/tls/fullchain.pem",
    keyFile: "/run/secrets/sovrel-relay-public/tls/privkey.pem",
  });
  assert.equal(example.security.metadataHmacKeyFile, "/run/secrets/sovrel-relay-public/keys/metadata-hmac.key");
  assert.equal(
    example.security.pushEncryptionKeyFile,
    "/run/secrets/sovrel-relay-public/keys/push-encryption.key",
  );
  assert.equal(example.stateFile, "/var/lib/sovrel-relay-public/state.json");
  assert.equal(example.push.mode, "management-only");
  assert.equal(example.maintenance.retentionIntervalMs, 3_600_000);
  assert.equal(example.logging.level, "info");
  assert.match(example.security.opsAdminTokenSha256, /^REPLACE_WITH_/);

  assert.throws(
    () => parsePublicRelayConfig(example),
    (error) => error instanceof PublicConfigError && error.code === "invalid_ops_token_hash",
  );

  const valid = structuredClone(example);
  valid.security.opsAdminTokenSha256 = hashOpsAdminToken("deploy-contract-placeholder-token");
  const parsed = parsePublicRelayConfig(valid);
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.push.mode, "management-only");
  assert.equal(parsed.dataPlane.tls?.certFile, valid.dataPlane.tls.certFile);
  assert.equal(parsed.controlPlane.port, 8788);
  assert.deepEqual(parsed.clientAddress, { mode: "direct" });
  assert.equal(parsed.policy.maxCredentialTtlMs, 300_000);
  assert.equal(parsed.retention.auditRetentionMs, 604_800_000);

  const dir = mkdtempSync(path.join(tmpdir(), "relay-public-config-"));
  try {
    const configFile = path.join(dir, "relay.public.json");
    writeFileSync(configFile, JSON.stringify(valid), "utf8");
    const loaded = loadPublicRelayConfig(configFile);
    assert.equal(loaded.stateFile, "/var/lib/sovrel-relay-public/state.json");
    assert.equal(loaded.security.pushEncryptionKeyFile, valid.security.pushEncryptionKeyFile);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("container recipe is multi-stage, non-root, and secret free", () => {
  const dockerfile = read("Dockerfile");
  const fromLines = dockerfile.match(/^FROM /gm) ?? [];
  assert.ok(fromLines.length >= 2, "Dockerfile must be multi-stage");
  assert.match(dockerfile, /AS build/);
  assert.match(dockerfile, /AS runtime/);
  assert.match(dockerfile, /npm ci --omit=dev --ignore-scripts/);
  assert.match(dockerfile, /COPY --from=build --chown=1000:1000 \/build\/dist\/src \.\/dist\/src/);
  assert.match(dockerfile, /^USER 1000:1000$/m);
  assert.match(dockerfile, /^STOPSIGNAL SIGTERM$/m);
  assert.match(dockerfile, /^EXPOSE 8787 8788$/m);
  assert.match(dockerfile, /HEALTHCHECK[\s\S]*dist\/src\/healthcheck\.js/);
  assert.match(dockerfile, /^CMD \["node", "dist\/src\/ops\/publicMain\.js"\]$/m);
  assert.doesNotMatch(dockerfile, /:latest\b/);
  assert.doesNotMatch(dockerfile, /^\s*(?:ARG|ENV)\s+.*(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY)/im);
  assert.doesNotMatch(dockerfile, /^USER\s+(?:root|0)\b/im);

  const ignore = read("Dockerfile.dockerignore").split(/\r?\n/);
  for (const pattern of ["node_modules", "dist", "test", "*.env", "*.pem", "*.key"]) {
    assert.ok(ignore.includes(pattern), `Dockerfile.dockerignore is missing ${pattern}`);
  }
  assert.equal(ignore.includes("*.json"), false, "package manifests must stay in the build context");
});

test("compose uses least privilege, read-only root, and only state is writable", () => {
  const compose = read("compose.yaml");
  const required = [
    "context: ../../../relay",
    "dockerfile: ../deploy/relay/public/Dockerfile",
    "init: true",
    "read_only: true",
    "cap_drop:",
    "      - ALL",
    "no-new-privileges:true",
    "pids_limit: 256",
    "mem_limit: 512m",
    "cpus: 1.5",
    "/tmp:rw,noexec,nosuid,nodev,size=16m",
    "RELAY_PUBLIC_CONFIG_FILE: ${RELAY_PUBLIC_CONFIG_FILE:-/config/relay.public.json}",
    "RELAY_HEALTH_URL: https://127.0.0.1:8788/readyz",
    "dist/src/healthcheck.js",
    "interval: 15s",
    "timeout: 5s",
    "retries: 5",
    "start_period: 15s",
    "stop_grace_period: 30s",
    "${RELAY_CONTROL_BIND_ADDRESS:-127.0.0.1}:${RELAY_CONTROL_PORT:-8788}:8788",
    "max-size: \"10m\"",
    "max-file: \"5\"",
  ];
  for (const item of required) assert.ok(compose.includes(item), `compose is missing ${item}`);
  assert.doesNotMatch(compose, /privileged:\s*true/);
  assert.doesNotMatch(compose, /\/var\/run\/docker\.sock/);
  assert.doesNotMatch(compose, /network_mode:\s*host/);
  assert.doesNotMatch(compose, /^\s*(?:TOKEN|SECRET|PASSWORD):/im);

  assert.equal((compose.match(/read_only: true/g) ?? []).length, 4);
  const volumeBlock = compose.match(/^    volumes:\r?\n([\s\S]*?)^    healthcheck:/m)?.[1];
  assert.ok(volumeBlock, "compose volumes block was not found");
  const entries = volumeBlock.split(/^      - type: bind\r?\n/m).slice(1);
  const byTarget = new Map();
  for (const entry of entries) {
    const target = entry.match(/^\s*target:\s*(\S+)/m)?.[1];
    if (target) byTarget.set(target, entry);
  }
  assert.equal(byTarget.size, 4);
  for (const target of [
    "/config",
    "/run/secrets/sovrel-relay-public/tls",
    "/run/secrets/sovrel-relay-public/keys",
  ]) {
    assert.match(byTarget.get(target) ?? "", /read_only:\s*true/, `${target} must be read-only`);
  }
  const stateMount = byTarget.get("/var/lib/sovrel-relay-public") ?? "";
  assert.ok(stateMount, "persistent state mount is missing");
  assert.doesNotMatch(stateMount, /read_only:\s*true/);
});

test("environment and TLS examples contain placeholders only", () => {
  const publicEnv = read("public.env.example");
  assert.match(publicEnv, /^RELAY_NODE_IMAGE=node:22-bookworm-slim$/m);
  assert.match(publicEnv, /^RELAY_PUBLIC_CONFIG_FILE=\/config\/relay\.public\.json$/m);
  assert.match(publicEnv, /^RELAY_CONTROL_BIND_ADDRESS=127\.0\.0\.1$/m);
  assert.match(publicEnv, /^RELAY_CONFIG_DIR=\/etc\/sovrel-relay-public\/config$/m);
  assert.match(publicEnv, /^RELAY_TLS_DIR=\/etc\/sovrel-relay-public\/tls$/m);
  assert.match(publicEnv, /^RELAY_SECRETS_DIR=\/run\/secrets\/sovrel-relay-public\/keys$/m);
  assert.match(publicEnv, /^RELAY_STATE_DIR=\/var\/lib\/sovrel-relay-public$/m);
  assert.doesNotMatch(publicEnv, /^\s*(?:RELAY_)?(?:[A-Z0-9_]*TOKEN|[A-Z0-9_]*SECRET|[A-Z0-9_]*PASSWORD)=/m);

  const tlsEnv = read("tls.env.example");
  assert.match(tlsEnv, /^RELAY_PUBLIC_HOSTNAME=relay\.example\.com$/m);
  assert.match(tlsEnv, /^RELAY_TLS_CERT_FILE=\/run\/secrets\/sovrel-relay-public\/tls\/fullchain\.pem$/m);
  assert.match(tlsEnv, /^RELAY_TLS_KEY_FILE=\/run\/secrets\/sovrel-relay-public\/tls\/privkey\.pem$/m);
  assert.match(tlsEnv, /^RELAY_CONTROL_HEALTH_URL=https:\/\/127\.0\.0\.1:8788\/readyz$/m);
  assert.doesNotMatch(tlsEnv, /PRIVATE KEY|BEGIN CERTIFICATE/);
});

test("control HTTP health and metrics paths match the real server contract", async () => {
  const { PublicRelayControlPlane } = await importBuilt("control/controlPlane.js");
  const { ControlHttpServer } = await importBuilt("control/controlHttpServer.js");
  const { hashOpsAdminToken } = await importBuilt("control/validation.js");
  const { RELAY_PATH } = await importBuilt("protocol.js");
  assert.equal(RELAY_PATH, "/relay/v1");

  const port = await freePort();
  const controlPlane = new PublicRelayControlPlane({
    metadataHmacKey: Buffer.alloc(32, 7),
  });
  const opsToken = "deploy-contract-placeholder-ops-token";
  const server = new ControlHttpServer({
    host: "127.0.0.1",
    port,
    allowInsecureLoopback: true,
    controlPlane,
    opsAdminTokenSha256: hashOpsAdminToken(opsToken),
    metrics: () => ({
      json: { ok: true, source: "deploy-contract" },
      prometheus: "sovrel_relay_public_up 1\n",
    }),
  });
  const info = await server.start();
  const request = (pathname, init = {}) =>
    fetch(`${info.url}${pathname}`, { ...init, signal: AbortSignal.timeout(3000) });

  try {
    const health = await request("/healthz");
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });

    const ready = await request("/readyz");
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), { ready: true });

    const deniedMetrics = await request("/metrics");
    assert.equal(deniedMetrics.status, 401);
    const deniedPayload = await deniedMetrics.json();
    assert.equal(deniedPayload.error.code, "unauthorized");

    const metrics = await request("/metrics", {
      headers: { Authorization: `Bearer ${opsToken}` },
    });
    assert.equal(metrics.status, 200);
    assert.match(metrics.headers.get("content-type") ?? "", /^text\/plain; version=0\.0\.4/);
    assert.equal(await metrics.text(), "sovrel_relay_public_up 1\n");

    const opsMetrics = await request("/ops/v1/metrics", {
      headers: { Authorization: `Bearer ${opsToken}` },
    });
    assert.equal(opsMetrics.status, 200);
    const opsPayload = await opsMetrics.json();
    assert.equal(opsPayload.ok, true);
    assert.equal(opsPayload.result.source, "deploy-contract");

    const accounts = await request("/ops/v1/accounts", {
      headers: { Authorization: `Bearer ${opsToken}` },
    });
    assert.equal(accounts.status, 200);
    assert.deepEqual(await accounts.json(), {
      ok: true,
      result: { accounts: [], nextCursor: null },
    });
  } finally {
    await server.close();
  }
});

test("TLS reverse proxies expose only the data-plane path and local health", () => {
  const caddy = read("Caddyfile.example");
  assert.match(caddy, /^relay\.example\.com \{/m);
  assert.match(caddy, /path \/healthz \/readyz/);
  assert.match(caddy, /remote_ip 127\.0\.0\.1 ::1/);
  assert.match(caddy, /@relay path \/relay\/v1/);
  assert.match(caddy, /reverse_proxy 127\.0\.0\.1:8787/);
  assert.match(caddy, /header_up X-Forwarded-For \{remote_host\}/);
  assert.match(caddy, /flush_interval -1/);
  assert.match(caddy, /respond 404/);
  assert.doesNotMatch(caddy, /8788|\/metrics|\/ops\/v1|\/control\/v1/);

  const nginx = read("nginx.conf.example");
  assert.match(nginx, /server_name relay\.example\.com;/);
  assert.match(nginx, /ssl_protocols TLSv1\.2 TLSv1\.3;/);
  assert.match(nginx, /location = \/relay\/v1/);
  assert.match(nginx, /proxy_http_version 1\.1;/);
  assert.match(nginx, /proxy_set_header Upgrade \$http_upgrade;/);
  assert.match(nginx, /proxy_set_header X-Forwarded-For \$remote_addr;/);
  assert.match(nginx, /proxy_buffering off;/);
  assert.match(nginx, /proxy_request_buffering off;/);
  assert.match(nginx, /deny all;/);
  assert.match(nginx, /location \/ \{\s*return 404;/);
  assert.doesNotMatch(nginx, /8788|\/metrics|\/ops\/v1|\/control\/v1/);
});

test("systemd unit uses the agreed runner, env, and restrictive sandbox", () => {
  const unit = read("sovrel-relay-public.service.example");
  for (const required of [
    "User=relay-public",
    "Group=relay-public",
    "Environment=NODE_ENV=production",
    "Environment=RELAY_PUBLIC_CONFIG_FILE=/etc/sovrel-relay-public/config/relay.public.json",
    "ExecStart=/usr/bin/node dist/src/ops/publicMain.js",
    "Restart=on-failure",
    "TimeoutStopSec=30",
    "KillSignal=SIGTERM",
    "NoNewPrivileges=yes",
    "PrivateTmp=yes",
    "PrivateDevices=yes",
    "ProtectSystem=strict",
    "ProtectHome=yes",
    "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6",
    "CapabilityBoundingSet=",
    "AmbientCapabilities=",
    "UMask=0077",
    "StateDirectory=sovrel-relay-public",
    "StateDirectoryMode=0700",
    "ReadWritePaths=/var/lib/sovrel-relay-public",
  ]) {
    assert.ok(unit.includes(required), `systemd unit is missing ${required}`);
  }
  assert.doesNotMatch(unit, /^User=(?:root|0)$/m);
});

test("Prometheus scrape and alert rules use the public metric contract", () => {
  const scrape = read("prometheus.yml.example");
  assert.match(scrape, /metrics_path: \/metrics/);
  assert.match(scrape, /scheme: https/);
  assert.match(scrape, /credentials_file: \/etc\/prometheus\/secrets\/sovrel-relay-public-ops-token/);
  assert.match(scrape, /ca_file: \/etc\/prometheus\/tls\/sovrel-relay-public-ca\.pem/);
  assert.match(scrape, /server_name: relay\.example\.com/);
  assert.match(scrape, /- 127\.0\.0\.1:8788/);
  assert.doesNotMatch(scrape, /Bearer\s+[A-Za-z0-9]/);

  const alerts = read("sovrel-relay-public.rules.yml");
  for (const metric of [
    "sovrel_relay_public_up",
    "sovrel_relay_public_ready",
    "sovrel_relay_public_persistence_healthy",
    "sovrel_relay_public_persistence_failures_total",
    'sovrel_relay_public_join_denials_total{reason="rate_limited"}',
    "sovrel_relay_public_dataplane_slow_consumer_disconnects_total",
    "sovrel_relay_public_dataplane_peers",
    "sovrel_relay_public_retention_failures_total",
    "sovrel_relay_public_retention_runs_total",
  ]) {
    assert.ok(alerts.includes(metric), `alert rules are missing ${metric}`);
  }
  assert.match(alerts, /up\{job="sovrel-relay-public-control"\}/);
  for (const alert of [
    "SovrelRelayPublicTargetDown",
    "SovrelRelayPublicUnavailable",
    "SovrelRelayPublicNotReady",
    "SovrelRelayPublicPersistenceUnhealthy",
    "SovrelRelayPublicPersistenceFailures",
    "SovrelRelayPublicJoinRateLimited",
    "SovrelRelayPublicSlowConsumerDisconnects",
    "SovrelRelayPublicConnectionsNearCeiling",
    "SovrelRelayPublicRetentionFailures",
    "SovrelRelayPublicRetentionStalled",
  ]) {
    assert.match(alerts, new RegExp(`alert: ${alert}`));
  }
  assert.doesNotMatch(alerts, /sovrel_relay_public_control_up|active_connections/);
  assert.doesNotMatch(alerts, /account_id|route_id|remote_ip/);
});

test("deployment files and runbook contain no secrets, real domains, or launch claims", () => {
  const files = [...collectFiles(publicDir, new Set(["tests"])), docsFile];
  for (const file of files) {
    assert.ok(existsSync(file), `missing ${file}`);
  }
  const secretPatterns = [
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    /\b(?:rat|rjc|pc|rc|acct)_[A-Za-z0-9_-]{20,}\b/,
    /\bBearer [A-Za-z0-9._~+/-]{16,}\b/,
    /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\bsk-[A-Za-z0-9_-]{20,}\b/,
    /\b[a-f0-9]{64}\b/,
  ];
  const domainPattern = /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|app|cloud|ai)\b/gi;
  const forbiddenClaims = [
    /\u751f\u4ea7\u73af\u5883\u5df2\u90e8\u7f72/,
    /\u5df2\u6b63\u5f0f\u4e0a\u7ebf/,
    /\u5df2\u5b8c\u6210\u5b9e\u673a\u9a8c\u8bc1/,
    /\u5df2\u901a\u8fc7\u751f\u4ea7\u9a8c\u6536/,
    /\u5df2\u4e0a\u7ebf\u8fd0\u884c/,
    /\u5df2\u5b8c\u6210\u5916\u90e8\u90e8\u7f72/,
    /production[- ]ready/i,
  ];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const pattern of secretPatterns) {
      assert.doesNotMatch(text, pattern, `${path.relative(root, file)} contains a secret-like value`);
    }
    for (const match of text.matchAll(domainPattern)) {
      const domain = match[0].toLowerCase();
      assert.ok(
        domain === "example.com" || domain.endsWith(".example.com"),
        `${path.relative(root, file)} contains non-placeholder domain ${domain}`,
      );
    }
    for (const pattern of forbiddenClaims) {
      assert.doesNotMatch(text, pattern, `${path.relative(root, file)} contains an external launch claim`);
    }
  }

  const docs = readFileSync(docsFile, "utf8");
  const normalizedDocs = docs.replace(/\s+/g, " ");
  for (const phrase of [
    "\u4fe1\u4efb\u8fb9\u754c",
    "\u4e0d\u900f\u660e\u5e27",
    "\u672a\u6258\u7ba1",
    "\u672a\u5b9e\u673a\u9a8c\u8bc1",
    "\u8d26\u6237",
    "\u8bbe\u5907",
    "\u8def\u7531",
    "\u77ed\u65f6",
    "\u5355\u6b21",
    "\u79df\u6237\u9694\u79bb",
    "\u9650\u6d41",
    "\u80cc\u538b",
    "\u4fdd\u7559",
    "\u5ba1\u8ba1",
    "\u9690\u79c1",
    "management-only",
    "\u4e0d\u4e0b\u53d1",
    "/relay/v1",
    "/healthz",
    "/readyz",
    "/metrics",
    "/ops/v1",
    "/control/v1",
    "sovrel_relay_public_",
    "backup --config",
    "restore --config",
    "rotate-push-key --config",
    "\u5907\u4efd",
    "\u6062\u590d",
    "\u6545\u969c",
    "\u6ee5\u7528",
    "Caddy",
    "nginx",
    "systemd",
    "Compose",
  ]) {
    assert.ok(
      (phrase.includes(" --config") ? normalizedDocs : docs).includes(phrase),
      `runbook is missing required coverage: ${phrase}`,
    );
  }
});
