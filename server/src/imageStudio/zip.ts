import zlib from "node:zlib";

const LOCAL_FILE_SIGNATURE = 0x04034b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const DATA_DESCRIPTOR_SIGNATURE = 0x08074b50;
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const UTF8_AND_DATA_DESCRIPTOR_FLAGS = 0x0808;
const STORED_METHOD = 0;
const DOS_DATE_1980_01_01 = 0x0021;
const LOCAL_HEADER_BYTES = 30;
const DATA_DESCRIPTOR_BYTES = 16;
const CENTRAL_HEADER_BYTES = 46;
const END_RECORD_BYTES = 22;

export interface ImageStudioZipInput {
  name: string;
  size: number;
  chunks: AsyncIterable<Buffer>;
}

export interface ImageStudioZipLayout {
  names: Buffer[];
  localOffsets: number[];
  centralDirectoryLength: number;
  archiveLength: number;
}

export function safeZipEntryName(raw: string): string {
  const base = raw.replace(/\\/g, "/").split("/").pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").replace(/^\.+/, "");
  return cleaned.slice(0, 160) || "image.bin";
}

function validateEntries(entries: readonly { name: string; size: number }[]): void {
  if (entries.length === 0) {
    throw new Error("ZIP archive requires at least one entry");
  }
  if (entries.length > 0xffff) {
    throw new Error("ZIP archive contains too many entries");
  }
  for (const entry of entries) {
    if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > 0xffffffff) {
      throw new Error("ZIP entry is too large");
    }
  }
}

export function planStoredZip(
  entries: readonly { name: string; size: number }[],
): ImageStudioZipLayout {
  validateEntries(entries);
  const names: Buffer[] = [];
  const localOffsets: number[] = [];
  let localLength = 0;
  let centralDirectoryLength = 0;
  for (const entry of entries) {
    const name = Buffer.from(safeZipEntryName(entry.name), "utf8");
    if (name.length > 0xffff) {
      throw new Error("ZIP entry name is too long");
    }
    names.push(name);
    localOffsets.push(localLength);
    localLength += LOCAL_HEADER_BYTES + name.length + entry.size + DATA_DESCRIPTOR_BYTES;
    centralDirectoryLength += CENTRAL_HEADER_BYTES + name.length;
  }
  const archiveLength = localLength + centralDirectoryLength + END_RECORD_BYTES;
  if (archiveLength > 0xffffffff) {
    throw new Error("ZIP archive is too large");
  }
  return { names, localOffsets, centralDirectoryLength, archiveLength };
}

function localHeader(nameLength: number): Buffer {
  const header = Buffer.alloc(LOCAL_HEADER_BYTES);
  header.writeUInt32LE(LOCAL_FILE_SIGNATURE, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(UTF8_AND_DATA_DESCRIPTOR_FLAGS, 6);
  header.writeUInt16LE(STORED_METHOD, 8);
  header.writeUInt16LE(0, 10);
  header.writeUInt16LE(DOS_DATE_1980_01_01, 12);
  header.writeUInt32LE(0, 14);
  header.writeUInt32LE(0, 18);
  header.writeUInt32LE(0, 22);
  header.writeUInt16LE(nameLength, 26);
  header.writeUInt16LE(0, 28);
  return header;
}

function dataDescriptor(crc: number, size: number): Buffer {
  const descriptor = Buffer.alloc(DATA_DESCRIPTOR_BYTES);
  descriptor.writeUInt32LE(DATA_DESCRIPTOR_SIGNATURE, 0);
  descriptor.writeUInt32LE(crc, 4);
  descriptor.writeUInt32LE(size, 8);
  descriptor.writeUInt32LE(size, 12);
  return descriptor;
}

function centralHeader(
  nameLength: number,
  crc: number,
  size: number,
  localOffset: number,
): Buffer {
  const header = Buffer.alloc(CENTRAL_HEADER_BYTES);
  header.writeUInt32LE(CENTRAL_DIRECTORY_SIGNATURE, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(UTF8_AND_DATA_DESCRIPTOR_FLAGS, 8);
  header.writeUInt16LE(STORED_METHOD, 10);
  header.writeUInt16LE(0, 12);
  header.writeUInt16LE(DOS_DATE_1980_01_01, 14);
  header.writeUInt32LE(crc, 16);
  header.writeUInt32LE(size, 20);
  header.writeUInt32LE(size, 24);
  header.writeUInt16LE(nameLength, 28);
  header.writeUInt16LE(0, 30);
  header.writeUInt16LE(0, 32);
  header.writeUInt16LE(0, 34);
  header.writeUInt16LE(0, 36);
  header.writeUInt32LE(0, 38);
  header.writeUInt32LE(localOffset, 42);
  return header;
}

function endRecord(entryCount: number, centralDirectoryLength: number, centralOffset: number): Buffer {
  const end = Buffer.alloc(END_RECORD_BYTES);
  end.writeUInt32LE(END_OF_CENTRAL_DIRECTORY_SIGNATURE, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entryCount, 8);
  end.writeUInt16LE(entryCount, 10);
  end.writeUInt32LE(centralDirectoryLength, 12);
  end.writeUInt32LE(centralOffset, 16);
  end.writeUInt16LE(0, 20);
  return end;
}

export async function* streamStoredZip(
  entries: readonly ImageStudioZipInput[],
): AsyncGenerator<Buffer> {
  const layout = planStoredZip(entries);
  const centralParts: Buffer[] = [];
  let localOffset = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    const name = layout.names[index]!;
    yield localHeader(name.length);
    yield name;

    let crc = 0;
    let size = 0;
    for await (const chunk of entry.chunks) {
      size += chunk.byteLength;
      if (size > entry.size) {
        throw new Error("ZIP entry changed while it was being streamed");
      }
      crc = zlib.crc32(chunk, crc);
      yield chunk;
    }
    if (size !== entry.size) {
      throw new Error("ZIP entry changed while it was being streamed");
    }
    yield dataDescriptor(crc, size);
    centralParts.push(centralHeader(name.length, crc, size, localOffset), name);
    localOffset += LOCAL_HEADER_BYTES + name.length + size + DATA_DESCRIPTOR_BYTES;
  }
  const centralDirectory = Buffer.concat(centralParts);
  yield centralDirectory;
  yield endRecord(entries.length, centralDirectory.length, localOffset);
}
