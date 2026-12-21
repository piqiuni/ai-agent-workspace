import { lstatSync, readFileSync, statSync } from "node:fs";

export function loadGatewayControlSecret(filePath: string): Buffer {
  try {
    const linkStat = lstatSync(filePath);
    if (linkStat.isSymbolicLink() || !statSync(filePath).isFile()) {
      throw new Error("invalid file");
    }
    if (linkStat.size < 32 || linkStat.size > 4097) throw new Error("invalid size");
    const raw = readFileSync(filePath, "utf8").replace(/[\r\n]+$/u, "");
    if (/[\u0000-\u001f\u007f]/u.test(raw)) throw new Error("invalid bytes");
    const secret = Buffer.from(raw, "utf8");
    if (secret.byteLength < 32 || secret.byteLength > 4096) throw new Error("invalid size");
    return secret;
  } catch {
    throw new Error("invalid secret");
  }
}
