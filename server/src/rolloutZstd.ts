import { execFile } from "node:child_process";
import fs from "node:fs";
import zlib from "node:zlib";

const MAX_ZSTD_COMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_ZSTD_DECOMPRESSED_BYTES = 96 * 1024 * 1024;

export interface RolloutStatResult {
  identity: { size: number; mtimeMs: number; ino: number | null };
  resolvedPath: string;
}

export function isZstdRolloutPath(filePath: string): boolean {
  return /\.zst$/i.test(filePath.trim());
}

/** Stats `filePath` locally, falling back to `${filePath}.zst` when only the compressed rollout exists. */
export async function localStatWithZstFallback(
  filePath: string,
): Promise<RolloutStatResult | "missing" | null> {
  try {
    const stat = await fs.promises.stat(filePath);
    return {
      identity: { size: stat.size, mtimeMs: stat.mtimeMs, ino: Number(stat.ino) },
      resolvedPath: filePath,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
  if (isZstdRolloutPath(filePath)) return "missing";
  const zstPath = `${filePath}.zst`;
  try {
    const stat = await fs.promises.stat(zstPath);
    return {
      identity: { size: stat.size, mtimeMs: stat.mtimeMs, ino: Number(stat.ino) },
      resolvedPath: zstPath,
    };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : null;
  }
}

/** Builds a POSIX stat script that optionally probes `${path}.zst` and prints `size mtimeMs ino zFlag`. */
export function buildRemoteStatWithZstFallbackScript(
  quotedPath: string,
  checkZstFallback: boolean,
): string {
  const resolveTarget = checkZstFallback
    ? `p='${quotedPath}'; z=0; if [ ! -e "$p" ]; then if [ -e "\${p}.zst" ]; then p="\${p}.zst"; z=1; else printf 'missing\\n'; exit 0; fi; fi; `
    : `p='${quotedPath}'; z=0; if [ ! -e "$p" ]; then printf 'missing\\n'; exit 0; fi; `;
  return (
    resolveTarget +
    `s=$(stat -c %s -- "$p" 2>/dev/null || stat -f %z -- "$p" 2>/dev/null) || { printf 'unsupported\\n'; exit 0; }; ` +
    `i=$(stat -c %i -- "$p" 2>/dev/null || stat -f %i -- "$p" 2>/dev/null) || i=0; ` +
    `m=$(date -r "$p" +%s%3N 2>/dev/null); ` +
    `if [ -z "$m" ]; then ` +
    `sm=$(stat -c %Y -- "$p" 2>/dev/null || stat -f %m -- "$p" 2>/dev/null); ` +
    `if [ -n "$sm" ]; then m=$((sm * 1000)); else m=0; fi; fi; ` +
    `printf '%s %s %s %s\\n' "$s" "$m" "$i" "$z"`
  );
}

function decompressWithZstdBinary(filePath: string, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "zstd",
      ["-dc", "--", filePath],
      {
        encoding: "buffer",
        maxBuffer: MAX_ZSTD_DECOMPRESSED_BYTES,
        windowsHide: true,
        signal,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      },
    );
    child.stdin?.end();
  });
}

async function decompressLocalZstd(filePath: string, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  const stat = await fs.promises.stat(filePath);
  if (stat.size > MAX_ZSTD_COMPRESSED_BYTES) {
    throw new Error(`Zstd rollout exceeds ${MAX_ZSTD_COMPRESSED_BYTES} byte limit`);
  }
  const compressed = await fs.promises.readFile(filePath);
  signal?.throwIfAborted();
  const zstdFn = (zlib as unknown as {
    zstdDecompressSync?: (buf: Buffer, opts?: { maxOutputLength?: number }) => Buffer;
  }).zstdDecompressSync;
  if (typeof zstdFn === "function") {
    return zstdFn(compressed, { maxOutputLength: MAX_ZSTD_DECOMPRESSED_BYTES });
  }
  return await decompressWithZstdBinary(filePath, signal);
}

export async function readLocalZstdWindow(
  filePath: string,
  turns: number,
  windowBytes: number,
  fallbackBytes: number,
  taskStartedMarker: string,
  signal?: AbortSignal,
): Promise<{ text: string; coveredFromStart: boolean }> {
  const raw = await decompressLocalZstd(filePath, signal);
  signal?.throwIfAborted();
  const size = raw.length;
  const tailBytes = Math.min(size, windowBytes);
  const fullInTail = size <= windowBytes;
  const tailStart = size - tailBytes;
  const tail = tailStart === 0 ? raw : raw.subarray(tailStart);
  const marker = Buffer.from(taskStartedMarker);
  let searchAt = tail.length;
  let boundary = -1;
  let found = 0;
  for (; found < turns; found += 1) {
    const previous = tail.lastIndexOf(marker, searchAt - 1);
    if (previous < 0) break;
    boundary = previous;
    searchAt = previous;
  }
  const hasEarlierMarker = boundary > 0 ? tail.lastIndexOf(marker, boundary - 1) >= 0 : false;
  let start: number;
  let coveredFromStart = false;
  if (fullInTail && (!hasEarlierMarker || found < turns)) {
    start = 0;
    coveredFromStart = true;
  } else if (boundary >= 0) {
    const newline = tail.lastIndexOf(0x0a, boundary);
    start = tailStart + newline + 1;
    coveredFromStart = start === 0;
  } else {
    start = fullInTail ? 0 : Math.max(0, size - fallbackBytes);
    coveredFromStart = start === 0;
  }
  const sliceOffset = Math.max(0, start - tailStart);
  const text = sliceOffset === 0 ? tail.toString("utf8") : tail.subarray(sliceOffset).toString("utf8");
  return { text, coveredFromStart };
}

/**
 * Builds a POSIX shell command that decompresses a remote `.jsonl.zst` Codex
 * rollout via `zstd` (probing conda/local paths when PATH bootstrap is skipped)
 * or Python's `zstandard` module, then returns either `__SOVREL_FULL__\n<full>`
 * or the trailing `turns` window capped to `windowBytes`.
 */
export function buildRemoteZstdWindowScript(
  quotedPath: string,
  turns: number,
  windowBytes: number,
  fallbackBytes: number,
  taskStartedMarker: string,
): string {
  const pyMarker = JSON.stringify(taskStartedMarker);
  const pySlice =
    `import sys\n` +
    `data=sys.stdin.buffer.read()\n` +
    `if not data: sys.exit(1)\n` +
    `wb=${windowBytes}; fb=${fallbackBytes}; tr=${turns}; mk=${pyMarker}.encode("utf-8")\n` +
    `sz=len(data); tail=data[-wb:] if sz>wb else data; ts=sz-len(tail); ` +
    `idx=len(tail); b=-1; found=0\n` +
    `while found<tr:\n` +
    `  p=tail.rfind(mk,0,idx)\n` +
    `  if p<0: break\n` +
    `  b=p; idx=p; found+=1\n` +
    `has_prev=(b>0 and tail.rfind(mk,0,b)>=0)\n` +
    `if sz<=wb and (not has_prev or found<tr):\n` +
    `  sys.stdout.buffer.write(b"__SOVREL_FULL__\\n"+data)\n` +
    `elif b>=0:\n` +
    `  nl=tail.rfind(b"\\n",0,b); off=max(0,nl+1); sys.stdout.buffer.write(tail[off:])\n` +
    `else:\n` +
    `  sys.stdout.buffer.write(data if sz<=wb else data[-fb:])`;
  const pyB64 = Buffer.from(pySlice, "utf8").toString("base64");
  return (
    `zbin=$(command -v zstd 2>/dev/null || true); ` +
    `if [ -z "$zbin" ]; then ` +
    `for cand in /root/miniconda3/bin/zstd "$HOME/miniconda3/bin/zstd" /opt/conda/bin/zstd /usr/local/bin/zstd "$HOME/.local/bin/zstd"; do ` +
    `if [ -x "$cand" ]; then zbin="$cand"; break; fi; done; fi; ` +
    `py=$(command -v python3 2>/dev/null || command -v python 2>/dev/null || true); ` +
    `if [ -z "$py" ]; then for cand in /root/miniconda3/bin/python3 "$HOME/miniconda3/bin/python3" /opt/conda/bin/python3; do ` +
    `if [ -x "$cand" ]; then py="$cand"; break; fi; done; fi; ` +
    `if [ -z "$py" ]; then exit 1; fi; ` +
    `if [ -n "$zbin" ]; then "$zbin" -dc -- '${quotedPath}' | "$py" -c 'import base64; exec(base64.b64decode("${pyB64}").decode("utf-8"))'; ` +
    `else "$py" -c 'import zstandard,sys; zstandard.ZstdDecompressor().copy_stream(open(sys.argv[1],"rb"),sys.stdout.buffer)' '${quotedPath}' | "$py" -c 'import base64; exec(base64.b64decode("${pyB64}").decode("utf-8"))'; fi`
  );
}
