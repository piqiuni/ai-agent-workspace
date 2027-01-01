import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FiniteProcessSpec } from "./finite-process.js";

const MAX_FIELD_BYTES = 16 * 1024 * 1024;
const MAX_FIELDS = 4096;

function cscPath(): string | null {
  return [
    "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
    "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe",
  ].find((candidate) => fs.existsSync(candidate)) ?? null;
}

export function resolveWindowsFiniteExecutor(): string {
  const bundled = path.resolve(
    import.meta.dirname,
    "..",
    "windowsFiniteProcessExecutor.exe",
  );
  if (fs.existsSync(bundled)) return bundled;

  const source = path.resolve(
    import.meta.dirname,
    "..",
    "..",
    "src",
    "windowsFiniteProcessExecutor.cs",
  );
  const sourceBytes = fs.readFileSync(source);
  const digest = crypto.createHash("sha256").update(sourceBytes).digest("hex").slice(0, 16);
  const cached = path.join(
    os.tmpdir(),
    `sovrel-windows-finite-${digest}.exe`,
  );
  if (fs.existsSync(cached)) return cached;
  const compiler = cscPath();
  if (!compiler) throw new Error("Windows finite-command executor is unavailable");
  try {
    execFileSync(
      compiler,
      [
        "/nologo",
        "/optimize+",
        "/target:exe",
        "/platform:anycpu",
        `/out:${cached}`,
        source,
      ],
      { stdio: "ignore", timeout: 30_000 },
    );
  } catch {
    throw new Error("Windows finite-command executor could not be built");
  }
  return cached;
}

function writeInput(root: string, input: string | Buffer | undefined): string {
  if (input === undefined) return "";
  const inputPath = path.join(root, "stdin.bin");
  fs.writeFileSync(inputPath, typeof input === "string" ? Buffer.from(input) : input);
  return inputPath;
}

export function writeWindowsFiniteProcessRequest(input: {
  root: string;
  spec: FiniteProcessSpec;
  stdoutPath: string;
  stderrPath: string;
}): string {
  const fields = [
    input.spec.command,
    ...input.spec.args,
    writeInput(input.root, input.spec.input),
    input.stdoutPath,
    input.stderrPath,
  ];
  if (fields.length < 4 || fields.length > MAX_FIELDS) {
    throw new RangeError("finite process has too many arguments");
  }
  const encoded = fields.map((field) => {
    const bytes = Buffer.from(field, "utf8");
    if (bytes.byteLength > MAX_FIELD_BYTES) {
      throw new RangeError("finite process argument is too large");
    }
    return bytes;
  });
  const size = 4 + encoded.reduce((total, bytes) => total + 4 + bytes.byteLength, 0);
  const request = Buffer.allocUnsafe(size);
  let offset = 0;
  request.writeInt32LE(encoded.length, offset);
  offset += 4;
  for (const bytes of encoded) {
    request.writeInt32LE(bytes.byteLength, offset);
    offset += 4;
    bytes.copy(request, offset);
    offset += bytes.byteLength;
  }
  const requestPath = path.join(input.root, "request.bin");
  fs.writeFileSync(requestPath, request, { mode: 0o600 });
  return requestPath;
}
