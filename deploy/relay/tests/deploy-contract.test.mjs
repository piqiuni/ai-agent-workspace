import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("container recipe is multi-stage, non-root and environment-secret free", () => {
  const dockerfile = read("Dockerfile");
  assert.match(dockerfile, /FROM .* AS build/);
  assert.match(dockerfile, /FROM .* AS runtime/);
  assert.match(dockerfile, /USER node/);
  assert.match(dockerfile, /npm ci --omit=dev/);
  assert.doesNotMatch(dockerfile, /:latest\b/);
  assert.doesNotMatch(dockerfile, /ARG .*TOKEN|ENV .*TOKEN|ARG .*SECRET|ENV .*SECRET/);
});

test("compose enables read-only least privilege and mounts only config and TLS", () => {
  const compose = read("compose.yaml");
  for (const required of [
    "read_only: true",
    "cap_drop:",
    "ALL",
    "no-new-privileges:true",
    "pids_limit: 128",
    "mem_limit: 256m",
    "/config",
    "/run/secrets/sovrel-relay/tls",
    "read_only: true",
    "dist/src/healthcheck.js",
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
  assert.match(read("Caddyfile.example"), /reverse_proxy 127\.0\.0\.1:8787/);
  const nginx = read("nginx.conf.example");
  assert.match(nginx, /proxy_set_header Upgrade/);
  assert.match(nginx, /proxy_buffering off/);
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
