import net from "node:net";

const deniedAddresses = new net.BlockList();

for (const [network, prefix, family] of [
  ["0.0.0.0", 8, "ipv4"],
  ["127.0.0.0", 8, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["224.0.0.0", 3, "ipv4"],
  ["::ffff:0.0.0.0", 104, "ipv6"],
  ["::ffff:127.0.0.0", 104, "ipv6"],
  ["::ffff:169.254.0.0", 112, "ipv6"],
  ["::ffff:224.0.0.0", 99, "ipv6"],
  ["::0.0.0.0", 104, "ipv6"],
  ["::127.0.0.0", 104, "ipv6"],
  ["::169.254.0.0", 112, "ipv6"],
  ["::224.0.0.0", 99, "ipv6"],
  ["fe80::", 10, "ipv6"],
  ["ff00::", 8, "ipv6"],
] as const) {
  deniedAddresses.addSubnet(network, prefix, family);
}
deniedAddresses.addAddress("::", "ipv6");
deniedAddresses.addAddress("::1", "ipv6");

export function isDeniedSshGatewayIp(value: string): boolean | null {
  const family = net.isIP(value);
  if (family !== 4 && family !== 6) return null;
  return deniedAddresses.check(value, family === 4 ? "ipv4" : "ipv6");
}
