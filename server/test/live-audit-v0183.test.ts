import assert from "node:assert/strict";
import test from "node:test";
import { computeStreamPollDelayMs } from "../src/routes/sessions/stream.js";
import { describeRemoteEntry, detectLanIpv4Addresses } from "../src/remoteEntry.js";

test("v0.1.83: computeStreamPollDelayMs backs off idle sessions exponentially and stays fast when active", () => {
  // Active running or externally busy sessions stay on 2.5s cadence.
  assert.equal(
    computeStreamPollDelayMs({ status: "running", externalBusy: false, unchangedTicks: 5, lastSnapshotElapsedMs: 120 }),
    2_500,
  );
  assert.equal(
    computeStreamPollDelayMs({ status: "idle", externalBusy: true, unchangedTicks: 5, lastSnapshotElapsedMs: 120 }),
    2_500,
  );

  // Idle unchanged sessions back off 8s -> 16s -> 32s -> 60s.
  assert.equal(
    computeStreamPollDelayMs({ status: "idle", externalBusy: false, unchangedTicks: 0, lastSnapshotElapsedMs: 120 }),
    8_000,
  );
  assert.equal(
    computeStreamPollDelayMs({ status: "idle", externalBusy: false, unchangedTicks: 1, lastSnapshotElapsedMs: 120 }),
    16_000,
  );
  assert.equal(
    computeStreamPollDelayMs({ status: "idle", externalBusy: false, unchangedTicks: 2, lastSnapshotElapsedMs: 120 }),
    32_000,
  );
  assert.equal(
    computeStreamPollDelayMs({ status: "idle", externalBusy: false, unchangedTicks: 3, lastSnapshotElapsedMs: 120 }),
    60_000,
  );
  assert.equal(
    computeStreamPollDelayMs({ status: "idle", externalBusy: false, unchangedTicks: 9, lastSnapshotElapsedMs: 120 }),
    60_000,
  );

  // Slow reads extend delay up to 60s ceiling.
  assert.equal(
    computeStreamPollDelayMs({ status: "running", externalBusy: false, unchangedTicks: 0, lastSnapshotElapsedMs: 5_000 }),
    10_000,
  );
  assert.equal(
    computeStreamPollDelayMs({ status: "idle", externalBusy: false, unchangedTicks: 0, lastSnapshotElapsedMs: 45_000 }),
    60_000,
  );
});

test("v0.1.83: detectLanIpv4Addresses filters loopback/link-local and prefers 192.168 > 10 > 172.16-31", () => {
  const ips = detectLanIpv4Addresses({
    lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "", internal: true, cidr: "127.0.0.1/8" }],
    apipa: [{ address: "169.254.12.34", netmask: "255.255.0.0", family: "IPv4", mac: "", internal: false, cidr: "169.254.12.34/16" }],
    veth: [{ address: "172.20.0.5", netmask: "255.255.0.0", family: "IPv4", mac: "", internal: false, cidr: "172.20.0.5/16" }],
    corp: [{ address: "10.0.0.15", netmask: "255.0.0.0", family: "IPv4", mac: "", internal: false, cidr: "10.0.0.15/8" }],
    wifi: [{ address: "192.168.1.42", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: "192.168.1.42/24" }],
    v6: [{ address: "fe80::1", netmask: "ffff::", family: "IPv6", mac: "", internal: false, cidr: "fe80::1/64", scopeid: 1 }],
  });
  assert.deepEqual(ips, ["192.168.1.42", "10.0.0.15", "172.20.0.5"]);

  const entry = describeRemoteEntry({
    host: "127.0.0.1",
    port: 8060,
    sessionTtlMs: 3600_000,
    request: { protocol: "http" },
  });
  assert.ok("suggestedLanOrigin" in entry.gateway);
  if (entry.gateway.suggestedLanOrigin !== null) {
    assert.match(entry.gateway.suggestedLanOrigin!, /^http:\/\/\d+\.\d+\.\d+\.\d+:8060$/);
  }
});
