import fs from "node:fs";

export interface ImageDimensions {
  width: number;
  height: number;
}

const MAX_HEADER_BYTES = 256 * 1024;

function validSize(width: number, height: number): ImageDimensions | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  if (width > 100_000 || height > 100_000) return null;
  return { width: Math.trunc(width), height: Math.trunc(height) };
}

function pngDimensions(data: Buffer): ImageDimensions | null {
  if (data.length < 24 || data.readUInt32BE(0) !== 0x89504e47) return null;
  if (data.toString("ascii", 12, 16) !== "IHDR") return null;
  return validSize(data.readUInt32BE(16), data.readUInt32BE(20));
}

function gifDimensions(data: Buffer): ImageDimensions | null {
  if (data.length < 10) return null;
  const signature = data.toString("ascii", 0, 6);
  if (signature !== "GIF87a" && signature !== "GIF89a") return null;
  return validSize(data.readUInt16LE(6), data.readUInt16LE(8));
}

function jpegDimensions(data: Buffer): ImageDimensions | null {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < data.length) {
    if (data[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let marker = data[offset + 1] ?? 0;
    while (marker === 0xff && offset + 2 < data.length) {
      offset += 1;
      marker = data[offset + 1] ?? 0;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    if (offset + 4 > data.length) return null;
    const length = data.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > data.length) return null;
    const isStartOfFrame =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (isStartOfFrame && length >= 7) {
      return validSize(data.readUInt16BE(offset + 7), data.readUInt16BE(offset + 5));
    }
    offset += 2 + length;
  }
  return null;
}

function webpDimensions(data: Buffer): ImageDimensions | null {
  if (
    data.length < 30 ||
    data.toString("ascii", 0, 4) !== "RIFF" ||
    data.toString("ascii", 8, 12) !== "WEBP"
  ) {
    return null;
  }
  const chunk = data.toString("ascii", 12, 16);
  if (chunk === "VP8X") {
    return validSize(data.readUIntLE(24, 3) + 1, data.readUIntLE(27, 3) + 1);
  }
  if (chunk === "VP8L" && data[20] === 0x2f) {
    const bits = data.readUInt32LE(21);
    return validSize((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (chunk === "VP8 ") {
    if (data.toString("hex", 23, 26) !== "9d012a") return null;
    return validSize(data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff);
  }
  return null;
}

export function readImageDimensions(data: Buffer): ImageDimensions | null {
  return (
    pngDimensions(data) ??
    jpegDimensions(data) ??
    gifDimensions(data) ??
    webpDimensions(data)
  );
}

export function readImageDimensionsFromFile(filePath: string): ImageDimensions | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(MAX_HEADER_BYTES);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return readImageDimensions(buffer.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* best-effort close */
      }
    }
  }
}
