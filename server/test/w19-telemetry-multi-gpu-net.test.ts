import assert from "node:assert/strict";
import test from "node:test";
import { parseNvidiaSmiAllOutput, parseNvidiaSmiOutput, parseRemoteGpuList } from "../src/telemetryGpu.js";
import { parseLinuxProcNetSnapshot, parseLinkSpeedMbps, computeNetRate } from "../src/telemetryNet.js";
import { clearHostTelemetry, parseRemoteTelemetry } from "../src/telemetry.js";

test("#203 parseNvidiaSmiAllOutput handles multi-card 8-column output and preserves legacy 4-column shape", () => {
  const twoA100 = [
    "0, NVIDIA A100-SXM4-80GB, 38, 14200, 81920, 44, 165.4, 400.0",
    "1, NVIDIA A100-SXM4-80GB, 72, 48120, 81920, 56, 289.2, 400.0",
  ].join("\n");
  const list = parseNvidiaSmiAllOutput(twoA100);
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], {
    index: 0,
    name: "NVIDIA A100-SXM4-80GB",
    percent: 38,
    memoryUsedBytes: 14200 * 1024 * 1024,
    memoryTotalBytes: 81920 * 1024 * 1024,
    temperatureC: 44,
    powerWatts: 165.4,
    powerLimitWatts: 400,
    source: "nvidia-smi",
  });
  assert.equal(list[1]?.index, 1);
  assert.equal(list[1]?.percent, 72);
  assert.equal(list[1]?.temperatureC, 56);

  const legacy = parseNvidiaSmiOutput("NVIDIA RTX 4090, 21, 2048, 24564\n");
  assert.deepEqual(legacy, {
    name: "NVIDIA RTX 4090",
    percent: 21,
    memoryUsedBytes: 2048 * 1024 * 1024,
    memoryTotalBytes: 24564 * 1024 * 1024,
    source: "nvidia-smi",
  });
});

test("#203 parseRemoteTelemetry extracts multiple GPUs, network throughput, link bandwidth, swap & uptime", () => {
  const stdout = [
    "platform=Linux",
    "load1=4.80",
    "cpu_count=64",
    "uptime_sec=172890",
    "cpu_model=AMD EPYC 7763 64-Core Processor",
    "memory_total_kb=262144000",
    "memory_available_kb=131072000",
    "swap_total_kb=8388608",
    "swap_free_kb=6291456",
    "disk_mount=/personal_fast_storage",
    "disk_total_kb=1048576000",
    "disk_available_kb=524288000",
    "gpu_nvidia_item=0, NVIDIA A100-SXM4-80GB, 15, 8192, 81920, 40, 110.5, 400.0",
    "gpu_nvidia_item=1, NVIDIA A100-SXM4-80GB, 85, 65536, 81920, 62, 320.0, 400.0",
    "gpu_nvidia=0, NVIDIA A100-SXM4-80GB, 15, 8192, 81920, 40, 110.5, 400.0",
    "net_iface=ens3f0",
    "net_speed_mbps=10000",
    "net_rx_bytes=1000000",
    "net_tx_bytes=500000",
    "net_rx_bps=125000",
    "net_tx_bps=64000",
  ].join("\n");

  const netKey = "test-user:zgca-203";
  clearHostTelemetry("test-user", "zgca-203");
  const first = parseRemoteTelemetry(stdout, 10_000, netKey);
  assert.equal(first.gpus?.length, 2);
  assert.equal(first.gpus?.[0]?.name, "NVIDIA A100-SXM4-80GB");
  assert.equal(first.gpus?.[1]?.index, 1);
  assert.equal(first.gpus?.[1]?.percent, 85);
  assert.equal(first.network?.interfaceName, "ens3f0");
  assert.equal(first.network?.linkSpeedMbps, 10_000);
  assert.equal(first.network?.rxBytesPerSec, 125_000);
  assert.equal(first.network?.txBytesPerSec, 64_000);
  assert.equal(first.uptimeSec, 172_890);
  assert.equal(first.swap?.percent, 25);

  // Subsequent sample 10s later computes smoothed delta throughput from byte counters
  const secondStdout = stdout
    .replace("net_rx_bytes=1000000", "net_rx_bytes=11000000")
    .replace("net_tx_bytes=500000", "net_tx_bytes=2500000");
  const second = parseRemoteTelemetry(secondStdout, 20_000, netKey);
  assert.equal(second.network?.rxBytesPerSec, 1_000_000);
  assert.equal(second.network?.txBytesPerSec, 200_000);
  clearHostTelemetry("test-user", "zgca-203");
});

test("#203 network helpers parse /proc/net/dev, route default iface, link speed and counter wrap safely", () => {
  const procNetRoute = "Iface\tDestination\tGateway\tFlags\nlo\t00000000\t00000000\t0001\neth0\t00000000\t0100A8C0\t0003\n";
  const procNetDev = [
    "Inter-| Receive",
    " face |bytes packets errs drop fifo frame compressed multicast|bytes packets",
    "    lo: 9999999 10 0 0 0 0 0 0 9999999 10 0 0 0 0 0 0",
    "  eth0: 2048000 100 0 0 0 0 0 0 1024000 80 0 0 0 0 0 0",
  ].join("\n");
  const snap = parseLinuxProcNetSnapshot(
    procNetDev,
    procNetRoute,
    () => 2500,
    { interfaceName: "eth0", rxBytes: 1024000, txBytes: 512000, at: 1_000 },
    3_000,
  );
  assert.equal(snap.telemetry?.interfaceName, "eth0");
  assert.equal(snap.telemetry?.linkSpeedMbps, 2500);
  assert.equal(snap.telemetry?.rxBytesPerSec, 512_000);
  assert.equal(snap.telemetry?.txBytesPerSec, 256_000);

  assert.equal(parseLinkSpeedMbps("10 Gbps"), 10_000);
  assert.equal(parseLinkSpeedMbps(1_000_000_000), 1_000);
  assert.equal(parseLinkSpeedMbps("-1"), null);

  // Counter reset returns null instead of negative speeds
  assert.deepEqual(
    computeNetRate(
      { interfaceName: "eth0", rxBytes: 5000, txBytes: 5000, at: 1_000 },
      { interfaceName: "eth0", rxBytes: 100, txBytes: 200, at: 5_000 },
    ),
    { rxBytesPerSec: null, txBytesPerSec: null },
  );

  // parseRemoteGpuList falls back cleanly
  const vals = new Map<string, string>([["gpu_pci", "AMD Radeon RX 7900"]]);
  assert.equal(parseRemoteGpuList(vals).length, 1);
});
