import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  configExamplePath,
  readConfigExample,
  repoRoot,
  stunDir,
} from "./helpers.mjs";

const docsPath = path.join(repoRoot, "docs", "relay", "p2p-stun.md");
const unitPath = path.join(stunDir, "sovrel-stun.service.example");

function read(filePath) {
  return readFileSync(filePath, "utf8");
}

function productionSources() {
  return readdirSync(stunDir)
    .filter((name) => name.endsWith(".mjs"))
    .map((name) => path.join(stunDir, name));
}

test("runtime sources add no third-party dependency or non-STUN transport", () => {
  const files = productionSources();
  assert.deepEqual(files.map((file) => path.basename(file)).sort(), [
    "config.mjs",
    "healthcheck.mjs",
    "protocol.mjs",
    "rateLimiter.mjs",
    "server.mjs",
    "service.mjs",
  ]);
  assert.equal(existsSync(path.join(stunDir, "package.json")), false);
  assert.equal(existsSync(path.join(stunDir, "package-lock.json")), false);

  for (const file of files) {
    const source = read(file);
    for (const match of source.matchAll(/from\s+["']([^"']+)["']/g)) {
      const specifier = match[1];
      assert.ok(
        specifier.startsWith("node:") || specifier.startsWith("./"),
        `${path.basename(file)} imports non-builtin runtime dependency ${specifier}`,
      );
    }
    assert.doesNotMatch(source, /\bimport\s*\(/, `${path.basename(file)} uses dynamic import`);
  }

  const serviceSource = read(path.join(stunDir, "service.mjs"));
  assert.match(serviceSource, /dgram\.createSocket/);
  assert.match(serviceSource, /classifyStunDatagram/);
  assert.match(serviceSource, /encodeBindingResponse/);
  assert.doesNotMatch(serviceSource, /node:fs|node:net|node:tls|database|sqlite/i);
  assert.doesNotMatch(serviceSource, /createConnection\s*\(|net\.connect\s*\(/);
});

test("example config proves explicit listen, loopback health, and STUN-only features", () => {
  const example = readConfigExample();
  assert.equal(example.schemaVersion, 1);
  assert.equal(example.role, "stun-only");
  assert.deepEqual(example.features, {
    binding: true,
    turn: false,
    allocation: false,
    relay: false,
    forwarding: false,
    businessData: false,
  });
  assert.deepEqual(example.listeners, [
    { family: "ipv4", host: "0.0.0.0", port: 3478 },
    { family: "ipv6", host: "::", port: 3478 },
  ]);
  assert.deepEqual(example.health, { host: "127.0.0.1", port: 9641 });
  assert.equal(example.amplification.minRequestBytes, 20);
  assert.equal(example.amplification.echoRequestAttributes, false);
  assert.ok(example.amplification.maxRatio <= 2.5);
  assert.equal(example.logging.mode, "aggregate-only");
  assert.doesNotMatch(read(configExamplePath), /secret|token|password|privateKey/i);
});

test("systemd unit is isolated, stateless, restartable, and non-root", () => {
  const unit = read(unitPath);
  const required = [
    "Documentation=file:/opt/sovrel-stun/docs/relay/p2p-stun.md",
    "After=network-online.target",
    "StartLimitIntervalSec=60",
    "StartLimitBurst=5",
    "User=sovrel-stun",
    "Group=sovrel-stun",
    "WorkingDirectory=/opt/sovrel-stun/current",
    "Environment=NODE_ENV=production",
    "Environment=SOVREL_STUN_CONFIG_FILE=/etc/sovrel-stun/config/stun.json",
    "ExecStartPre=/usr/bin/node /opt/sovrel-stun/current/server.mjs --check-config",
    "ExecStart=/usr/bin/node /opt/sovrel-stun/current/server.mjs",
    "Restart=on-failure",
    "RestartSec=2",
    "TimeoutStopSec=10",
    "KillSignal=SIGTERM",
    "NoNewPrivileges=yes",
    "PrivateTmp=yes",
    "PrivateDevices=yes",
    "ProtectSystem=strict",
    "ProtectHome=yes",
    "ProtectKernelTunables=yes",
    "ProtectKernelModules=yes",
    "ProtectKernelLogs=yes",
    "ProtectControlGroups=yes",
    "ProtectClock=yes",
    "ProtectHostname=yes",
    "RestrictNamespaces=yes",
    "RestrictSUIDSGID=yes",
    "RestrictRealtime=yes",
    "RestrictAddressFamilies=AF_INET AF_INET6",
    "LockPersonality=yes",
    "SystemCallArchitectures=native",
    "CapabilityBoundingSet=",
    "AmbientCapabilities=",
    "UMask=0077",
    "MemoryMax=128M",
    "TasksMax=32",
    "LimitNOFILE=1024",
    "StandardOutput=journal",
    "StandardError=journal",
    "SyslogIdentifier=sovrel-stun",
  ];
  for (const line of required) {
    assert.ok(unit.includes(line), `systemd unit is missing ${line}`);
  }
  assert.doesNotMatch(unit, /^User=(?:root|0)$/m);
  assert.doesNotMatch(unit, /^(?:StateDirectory|ReadWritePaths|RuntimeDirectory)=/m);
  assert.doesNotMatch(unit, /CAP_NET_ADMIN|CAP_NET_BIND_SERVICE|EnvironmentFile=/);
  assert.doesNotMatch(unit, /3479|turn|cloudflared|Tunnel/i);
});

test("runbook covers public UDP, firewall, privacy, health, rollback, and verification limits", () => {
  const docs = read(docsPath);
  const required = [
    "ADR 0041",
    "未部署到真实服务器",
    "不是生产就绪证明",
    "STUN",
    "XOR-MAPPED-ADDRESS",
    "TURN",
    "allocation",
    "forwarding",
    "业务数据",
    "Cloudflare Tunnel",
    "Docker/Podman",
    "源地址",
    "systemd",
    "SOVREL_STUN_CONFIG_FILE",
    "config.example.json",
    "127.0.0.1",
    "::1",
    "3478",
    "9641",
    "ipv6Only",
    "Limit",
    "token bucket",
    "sourceIdleTtlMs",
    "maxTrackedSources",
    "静默丢弃",
    "固定 32 字节",
    "IPv6 固定 44 字节",
    "1.6 倍",
    "2.2 倍",
    "/healthz",
    "/readyz",
    "/metrics",
    "sovrel_stun_dropped_total",
    "sovrel_stun_rate_limited_total",
    "不记录原始 IP",
    "不按请求写日志",
    "SIGTERM",
    "重启",
    "升级",
    "回滚",
    "防火墙",
    "UDP 3478",
    "TCP 9641",
    "DNS",
    "IPv4",
    "IPv6",
    "本地与隔离验证",
    "systemd-analyze verify",
  ];
  for (const phrase of required) {
    assert.ok(docs.includes(phrase), `runbook is missing required coverage: ${phrase}`);
  }

  const falseClaims = [
    /已完成生产部署/,
    /已正式上线/,
    /production[- ]ready/i,
    /已通过公网验证/,
  ];
  for (const pattern of falseClaims) {
    assert.doesNotMatch(docs, pattern, "runbook must not claim unverified production status");
  }
  assert.match(docs, /公网 UDP 可达性.*未在本 Issue 中验证/s);
});

test("deployment assets and runbook contain no secrets or real domains", () => {
  const files = [
    ...productionSources(),
    configExamplePath,
    unitPath,
    docsPath,
  ];
  const secretPatterns = [
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    /\bBearer [A-Za-z0-9._~+/-]{16,}\b/,
    /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\bsk-[A-Za-z0-9_-]{20,}\b/,
    /\b[a-f0-9]{64}\b/,
  ];
  const domainPattern = /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|app|cloud|ai)\b/gi;
  for (const file of files) {
    const text = read(file);
    for (const pattern of secretPatterns) {
      assert.doesNotMatch(
        text,
        pattern,
        `${path.relative(repoRoot, file)} contains a secret-like value`,
      );
    }
    for (const match of text.matchAll(domainPattern)) {
      const domain = match[0].toLowerCase();
      assert.ok(
        domain === "example.com" || domain.endsWith(".example.com"),
        `${path.relative(repoRoot, file)} contains non-placeholder domain ${domain}`,
      );
    }
  }
});
