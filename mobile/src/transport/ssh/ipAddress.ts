function parseIpv4(value: string): [number, number, number, number] | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    octets.push(octet);
  }
  return octets as [number, number, number, number];
}

function parseIpv6(value: string): number[] | null {
  if (value.includes('%')) return null;
  let normalized = value.toLowerCase();
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon < 0) return null;
  const tail = normalized.slice(lastColon + 1);
  if (tail.includes('.')) {
    const ipv4 = parseIpv4(tail);
    if (!ipv4) return null;
    const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if ([...left, ...right].some((part) => !/^[0-9a-f]{1,4}$/.test(part))) {
    return null;
  }
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  return [
    ...left.map((part) => Number.parseInt(part, 16)),
    ...Array.from({ length: missing }, () => 0),
    ...right.map((part) => Number.parseInt(part, 16)),
  ];
}

function isDeniedIpv4(octets: readonly number[]): boolean {
  const first = octets[0]!;
  const second = octets[1]!;
  return (
    first === 0 ||
    first === 127 ||
    first >= 224 ||
    (first === 169 && second === 254)
  );
}

/**
 * Returns null for hostnames, otherwise whether an IP literal is a forbidden
 * loopback, link-local, unspecified, multicast or reserved SSH target.
 */
export function isDeniedSshGatewayIp(value: string): boolean | null {
  const ipv4 = parseIpv4(value);
  if (ipv4) return isDeniedIpv4(ipv4);
  const words = parseIpv6(value);
  if (!words) return null;
  if (
    words.every((word) => word === 0) ||
    (words.slice(0, 7).every((word) => word === 0) && words[7] === 1)
  ) {
    return true;
  }
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) {
    const mapped = [
      words[6]! >> 8,
      words[6]! & 0xff,
      words[7]! >> 8,
      words[7]! & 0xff,
    ];
    return isDeniedIpv4(mapped);
  }
  if (words.slice(0, 6).every((word) => word === 0)) {
    const compatible = [
      words[6]! >> 8,
      words[6]! & 0xff,
      words[7]! >> 8,
      words[7]! & 0xff,
    ];
    if (isDeniedIpv4(compatible)) return true;
  }
  return (
    (words[0]! & 0xffc0) === 0xfe80 ||
    (words[0]! & 0xff00) === 0xff00
  );
}
