import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { env } from "./env.js";

export class WindowsPinnedImageReaderUnavailableError extends Error {
  constructor() {
    super("Windows pinned image reader is unavailable");
    this.name = "WindowsPinnedImageReaderUnavailableError";
  }
}

export interface WindowsPinnedImageReaderOptions {
  dataDir?: string;
  cscPath?: string;
  /** Test-only observation hook; never serialized or logged. */
  onCompile?: () => void;
  compileTimeoutMs?: number;
}

export interface WindowsPinnedImageReaderInspection {
  sourcePath: string;
  manifestPath: string;
  executablePath: string;
  sourceSha256: string;
  artifactSha256: string;
}

const WINDOWS_PINNED_IMAGE_READER_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

internal static class Program
{
    private const uint FILE_GENERIC_READ = 0x00120089;
    private const uint FILE_SHARE_ALL = 0x00000007;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
    private const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
    private const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010;
    private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
    private const uint OBJ_CASE_INSENSITIVE = 0x00000040;
    private const uint FILE_OPEN = 1;
    private const uint FILE_DIRECTORY_FILE = 0x00000001;
    private const uint FILE_NON_DIRECTORY_FILE = 0x00000040;
    private const uint FILE_OPEN_REPARSE_POINT = 0x00200000;
    private const uint FILE_SYNCHRONOUS_IO_NONALERT = 0x00000020;

    [StructLayout(LayoutKind.Sequential)]
    private struct FILETIME
    {
        public uint Low;
        public uint High;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BY_HANDLE_FILE_INFORMATION
    {
        public uint Attributes;
        public FILETIME Creation;
        public FILETIME LastAccess;
        public FILETIME LastWrite;
        public uint VolumeSerial;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct UNICODE_STRING
    {
        public ushort Length;
        public ushort MaximumLength;
        public IntPtr Buffer;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct OBJECT_ATTRIBUTES
    {
        public int Length;
        public IntPtr RootDirectory;
        public IntPtr ObjectName;
        public uint Attributes;
        public IntPtr SecurityDescriptor;
        public IntPtr SecurityQualityOfService;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_STATUS_BLOCK
    {
        public IntPtr Status;
        public IntPtr Information;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(
        string fileName,
        uint desiredAccess,
        uint shareMode,
        IntPtr securityAttributes,
        uint creationDisposition,
        uint flagsAndAttributes,
        IntPtr templateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileInformationByHandle(
        SafeFileHandle file,
        out BY_HANDLE_FILE_INFORMATION information);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileSizeEx(SafeFileHandle file, out long size);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ReadFile(
        SafeFileHandle file,
        [Out] byte[] buffer,
        uint bytesToRead,
        out uint bytesRead,
        IntPtr overlapped);

    [DllImport("ntdll.dll")]
    private static extern int NtCreateFile(
        out SafeFileHandle file,
        uint desiredAccess,
        ref OBJECT_ATTRIBUTES objectAttributes,
        out IO_STATUS_BLOCK ioStatusBlock,
        IntPtr allocationSize,
        uint fileAttributes,
        uint shareAccess,
        uint createDisposition,
        uint createOptions,
        IntPtr eaBuffer,
        uint eaLength);

    private static int Main(string[] args)
    {
        try
        {
            if (args.Length != 3)
            {
                return 11;
            }
            long maxBytes;
            if (!long.TryParse(args[2], out maxBytes) || maxBytes <= 0)
            {
                return 11;
            }
            return ReadPinnedImage(args[0], args[1], maxBytes);
        }
        catch
        {
            return 11;
        }
    }

    private static int ReadPinnedImage(string rootArg, string targetArg, long maxBytes)
    {
        if (!Path.IsPathRooted(rootArg) || !Path.IsPathRooted(targetArg)) return 7;
        string root = NormalizeRoot(rootArg);
        string target = Path.GetFullPath(targetArg);
        string pathRoot = Path.GetPathRoot(root) ?? "";
        if (pathRoot.Length == 0) return 7;
        string rootPrefix = root.EndsWith(Path.DirectorySeparatorChar.ToString())
            ? root
            : root + Path.DirectorySeparatorChar;
        if (!target.StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase))
        {
            return 7;
        }
        string relative = target.Substring(rootPrefix.Length);
        string[] parts = relative.Split(new char[] { '\\', '/' });
        string rootRelative = root.Substring(pathRoot.Length);
        string[] rootParts = rootRelative.Length == 0
            ? new string[0]
            : rootRelative.Split(new char[] { '\\', '/' });
        if (parts.Length == 0 || !ValidComponents(parts) || !ValidComponents(rootParts))
        {
            return 7;
        }

        SafeFileHandle pathRootHandle = CreateFileW(
            ExtendedPath(pathRoot),
            FILE_GENERIC_READ,
            FILE_SHARE_ALL,
            IntPtr.Zero,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            IntPtr.Zero);
        if (pathRootHandle.IsInvalid)
        {
            int error = Marshal.GetLastWin32Error();
            return error == 2 || error == 3 ? 6 : 11;
        }

        var directories = new List<SafeFileHandle>();
        directories.Add(pathRootHandle);
        SafeFileHandle final = null;
        try
        {
            int check = ValidateHandle(pathRootHandle, true);
            if (check != 0) return check;
            SafeFileHandle parent = pathRootHandle;
            for (int index = 0; index < rootParts.Length; index++)
            {
                SafeFileHandle next;
                int status = OpenRelative(parent, rootParts[index], true, out next);
                if (status != 0) return status;
                directories.Add(next);
                parent = next;
            }
            for (int index = 0; index < parts.Length - 1; index++)
            {
                SafeFileHandle next;
                int status = OpenRelative(parent, parts[index], true, out next);
                if (status != 0) return status;
                directories.Add(next);
                parent = next;
            }
            int finalStatus = OpenRelative(parent, parts[parts.Length - 1], false, out final);
            if (finalStatus != 0) return finalStatus;

            long size;
            if (!GetFileSizeEx(final, out size)) return 11;
            if (size <= 0) return 9;
            if (size > maxBytes) return 10;

            Stream output = Console.OpenStandardOutput();
            WriteAscii(output, "SOVREL_IMAGE_READ_V1\n");
            WriteAscii(output, Convert.ToBase64String(Encoding.UTF8.GetBytes(root)) + "\n");
            WriteAscii(output, Convert.ToBase64String(Encoding.UTF8.GetBytes(target)) + "\n");
            byte[] buffer = new byte[65535];
            long remaining = size;
            while (remaining > 0)
            {
                uint wanted = (uint)Math.Min((long)buffer.Length, remaining);
                uint read;
                if (!ReadFile(final, buffer, wanted, out read, IntPtr.Zero) || read == 0)
                {
                    return 11;
                }
                WriteAscii(output, Convert.ToBase64String(buffer, 0, (int)read));
                remaining -= read;
            }
            WriteAscii(output, "\n");
            return 0;
        }
        finally
        {
            if (final != null) final.Dispose();
            for (int index = directories.Count - 1; index >= 0; index--)
            {
                directories[index].Dispose();
            }
        }
    }

    private static bool ValidComponents(string[] parts)
    {
        for (int index = 0; index < parts.Length; index++)
        {
            string part = parts[index];
            if (part.Length == 0 || part.Length > 255 || part == "." || part == ".." || part.IndexOf(':') >= 0)
            {
                return false;
            }
        }
        return true;
    }

    private static string NormalizeRoot(string value)
    {
        string full = Path.GetFullPath(value);
        string pathRoot = Path.GetPathRoot(full) ?? "";
        while (full.Length > pathRoot.Length &&
            (full.EndsWith("\\") || full.EndsWith("/")))
        {
            full = full.Substring(0, full.Length - 1);
        }
        return full;
    }

    private static string ExtendedPath(string fullPath)
    {
        if (fullPath.StartsWith("\\\\?\\")) return fullPath;
        if (fullPath.StartsWith("\\\\")) return "\\\\?\\UNC\\" + fullPath.Substring(2);
        return "\\\\?\\" + fullPath;
    }

    private static int OpenRelative(
        SafeFileHandle parent,
        string component,
        bool directory,
        out SafeFileHandle handle)
    {
        handle = null;
        IntPtr nameBuffer = Marshal.StringToHGlobalUni(component);
        IntPtr unicodePointer = IntPtr.Zero;
        try
        {
            UNICODE_STRING unicode = new UNICODE_STRING();
            unicode.Length = (ushort)(component.Length * 2);
            unicode.MaximumLength = (ushort)((component.Length + 1) * 2);
            unicode.Buffer = nameBuffer;
            unicodePointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UNICODE_STRING)));
            Marshal.StructureToPtr(unicode, unicodePointer, false);

            OBJECT_ATTRIBUTES attributes = new OBJECT_ATTRIBUTES();
            attributes.Length = Marshal.SizeOf(typeof(OBJECT_ATTRIBUTES));
            attributes.RootDirectory = parent.DangerousGetHandle();
            attributes.ObjectName = unicodePointer;
            attributes.Attributes = OBJ_CASE_INSENSITIVE;

            IO_STATUS_BLOCK ioStatus;
            uint options = FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT |
                (directory ? FILE_DIRECTORY_FILE : FILE_NON_DIRECTORY_FILE);
            int status = NtCreateFile(
                out handle,
                FILE_GENERIC_READ,
                ref attributes,
                out ioStatus,
                IntPtr.Zero,
                0,
                FILE_SHARE_ALL,
                FILE_OPEN,
                options,
                IntPtr.Zero,
                0);
            if (status < 0)
            {
                if (handle != null)
                {
                    handle.Dispose();
                    handle = null;
                }
                return MapNtStatus(status, directory);
            }
            int check = ValidateHandle(handle, directory);
            if (check != 0)
            {
                handle.Dispose();
                handle = null;
                return check;
            }
            return 0;
        }
        finally
        {
            if (unicodePointer != IntPtr.Zero) Marshal.FreeHGlobal(unicodePointer);
            Marshal.FreeHGlobal(nameBuffer);
        }
    }

    private static int MapNtStatus(int status, bool directory)
    {
        if (status == unchecked((int)0xC0000034) ||
            status == unchecked((int)0xC000003A) ||
            status == unchecked((int)0xC000000F))
        {
            return 4;
        }
        if (status == unchecked((int)0xC0000103) ||
            status == unchecked((int)0xC00000BA) ||
            status == unchecked((int)0xC000050B))
        {
            return directory ? 7 : (status == unchecked((int)0xC00000BA) ? 8 : 7);
        }
        return 11;
    }

    private static int ValidateHandle(SafeFileHandle handle, bool directory)
    {
        BY_HANDLE_FILE_INFORMATION information;
        if (!GetFileInformationByHandle(handle, out information))
        {
            return 11;
        }
        if ((information.Attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
        {
            return 7;
        }
        bool isDirectory = (information.Attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        if (directory)
        {
            return isDirectory ? 0 : 7;
        }
        return isDirectory ? 8 : 0;
    }

    private static void WriteAscii(Stream output, string value)
    {
        byte[] bytes = Encoding.ASCII.GetBytes(value);
        output.Write(bytes, 0, bytes.Length);
    }
}
`;

const SOURCE_BYTES = Buffer.from(WINDOWS_PINNED_IMAGE_READER_SOURCE, "utf8");
const SOURCE_SHA256 = crypto.createHash("sha256").update(SOURCE_BYTES).digest("hex");
const SOURCE_HASH_KEY = SOURCE_SHA256.slice(0, 20);
const DEFAULT_COMPILE_TIMEOUT_MS = 30_000;
const inflightPrewarm = new Map<string, Promise<string>>();

interface WindowsPinnedImageReaderManifest {
  schema: 1;
  sourceSha256: string;
  artifactSha256: string;
  artifactFile: string;
}

function unavailable(): WindowsPinnedImageReaderUnavailableError {
  return new WindowsPinnedImageReaderUnavailableError();
}

function sha256(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

async function sha256File(file: string): Promise<string> {
  const data = await fs.promises.readFile(file);
  return sha256(data);
}

function helperPaths(dataDir: string) {
  const cacheDir = path.join(
    path.resolve(dataDir),
    "native-helpers",
    "win32-pinned-image-reader",
    SOURCE_HASH_KEY,
  );
  return {
    cacheDir,
    sourcePath: path.join(cacheDir, "reader.cs"),
    manifestPath: path.join(cacheDir, "manifest.json"),
  };
}

function compilerCandidates(explicit: string | undefined): string[] {
  const windows = process.env.WINDIR || process.env.SystemRoot || "C:\\Windows";
  return [
    explicit,
    path.join(windows, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    path.join(windows, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ].filter((value): value is string => Boolean(value));
}

async function findCompiler(explicit: string | undefined): Promise<string | null> {
  for (const candidate of compilerCandidates(explicit)) {
    try {
      await fs.promises.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try the next known Windows compiler location.
    }
  }
  return null;
}

async function atomicWrite(destination: string, data: Buffer | string): Promise<void> {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  const temporary = `${destination}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.promises.writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await fs.promises.rename(temporary, destination);
        return;
      } catch {
        try {
          if ((await fs.promises.readFile(destination)).equals(bytes)) {
            await fs.promises.rm(temporary, { force: true });
            return;
          }
        } catch {
          // Another process may be replacing the complete file.
        }
        await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
      }
    }
    throw unavailable();
  } catch {
    try {
      await fs.promises.rm(temporary, { force: true });
    } catch {
      // Never expose temporary cache paths.
    }
    throw unavailable();
  }
}

async function publishSource(sourcePath: string): Promise<void> {
  try {
    if ((await sha256File(sourcePath)) === SOURCE_SHA256) return;
  } catch {
    // A missing or unreadable source is rebuilt from the embedded constant.
  }
  await atomicWrite(sourcePath, SOURCE_BYTES);
  if ((await sha256File(sourcePath)) !== SOURCE_SHA256) throw unavailable();
}

function parseManifest(raw: string): WindowsPinnedImageReaderManifest | null {
  try {
    const value = JSON.parse(raw) as Partial<WindowsPinnedImageReaderManifest>;
    if (
      value.schema !== 1 ||
      value.sourceSha256 !== SOURCE_SHA256 ||
      typeof value.artifactSha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(value.artifactSha256) ||
      typeof value.artifactFile !== "string" ||
      !/^reader-[0-9a-f]{64}-[0-9a-f]{16}\.exe$/.test(value.artifactFile)
    ) {
      return null;
    }
    return value as WindowsPinnedImageReaderManifest;
  } catch {
    return null;
  }
}

export async function inspectWindowsPinnedImageReader(
  options: WindowsPinnedImageReaderOptions = {},
): Promise<WindowsPinnedImageReaderInspection | null> {
  if (process.platform !== "win32") return null;
  const paths = helperPaths(options.dataDir ?? env.dataDir);
  try {
    const manifest = parseManifest(
      await fs.promises.readFile(paths.manifestPath, "utf8"),
    );
    if (!manifest) return null;
    const executablePath = path.resolve(paths.cacheDir, manifest.artifactFile);
    if (path.dirname(executablePath) !== paths.cacheDir) return null;
    if ((await sha256File(executablePath)) !== manifest.artifactSha256) return null;
    return {
      sourcePath: paths.sourcePath,
      manifestPath: paths.manifestPath,
      executablePath,
      sourceSha256: manifest.sourceSha256,
      artifactSha256: manifest.artifactSha256,
    };
  } catch {
    return null;
  }
}

async function runCompilerBounded(
  compiler: string,
  args: string[],
  timeoutMs: number,
): Promise<void> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw unavailable();
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(compiler, args, {
      stdio: "ignore",
      windowsHide: true,
    });
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (ok) resolve();
      else reject(unavailable());
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // The close/error event still terminates the promise.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Best-effort termination of the bounded compiler process.
        }
      }, 1_000);
      killTimer.unref?.();
    }, timeoutMs);
    child.once("error", () => finish(false));
    child.once("close", (code) => finish(code === 0 && !timedOut));
  });
}

async function verifyOrBuildWindowsPinnedImageReader(
  options: WindowsPinnedImageReaderOptions,
): Promise<string> {
  if (process.platform !== "win32") throw unavailable();
  const timeoutMs = options.compileTimeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw unavailable();
  const verified = await inspectWindowsPinnedImageReader(options);
  if (verified) return verified.executablePath;

  const paths = helperPaths(options.dataDir ?? env.dataDir);
  const temporaryOutput = path.join(
    paths.cacheDir,
    `reader-${process.pid}-${crypto.randomBytes(8).toString("hex")}.tmp.exe`,
  );
  try {
    await fs.promises.mkdir(paths.cacheDir, { recursive: true, mode: 0o700 });
    await publishSource(paths.sourcePath);
    const compiler = await findCompiler(options.cscPath);
    if (!compiler) throw unavailable();
    options.onCompile?.();
    await runCompilerBounded(
      compiler,
      [
        "/nologo",
        "/optimize+",
        "/target:exe",
        `/out:${temporaryOutput}`,
        paths.sourcePath,
      ],
      timeoutMs,
    );
    const artifactSha256 = await sha256File(temporaryOutput);
    const artifactFile = `reader-${artifactSha256}-${crypto.randomBytes(8).toString("hex")}.exe`;
    const artifactPath = path.join(paths.cacheDir, artifactFile);
    await fs.promises.rename(temporaryOutput, artifactPath);
    if ((await sha256File(artifactPath)) !== artifactSha256) throw unavailable();

    const manifest: WindowsPinnedImageReaderManifest = {
      schema: 1,
      sourceSha256: SOURCE_SHA256,
      artifactSha256,
      artifactFile,
    };
    await atomicWrite(paths.manifestPath, `${JSON.stringify(manifest)}\n`);
    const installed = await inspectWindowsPinnedImageReader(options);
    if (!installed) throw unavailable();
    return installed.executablePath;
  } catch (error) {
    try {
      await fs.promises.rm(temporaryOutput, { force: true });
    } catch {
      // Never surface helper paths or compiler diagnostics.
    }
    if (error instanceof WindowsPinnedImageReaderUnavailableError) throw error;
    throw unavailable();
  }
}

export function prewarmWindowsPinnedImageReader(
  options: WindowsPinnedImageReaderOptions = {},
): Promise<string> {
  if (process.platform !== "win32") {
    return Promise.reject(unavailable());
  }
  const dataDir = path.resolve(options.dataDir ?? env.dataDir);
  const key = dataDir;
  const running = inflightPrewarm.get(key);
  if (running) return running;
  const task = verifyOrBuildWindowsPinnedImageReader(options).finally(() => {
    inflightPrewarm.delete(key);
  });
  inflightPrewarm.set(key, task);
  return task;
}

export async function windowsPinnedImageReaderCommand(
  root: string,
  target: string,
  maxBytes: number,
  options: WindowsPinnedImageReaderOptions = {},
): Promise<string[]> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw unavailable();
  return [
    await prewarmWindowsPinnedImageReader(options),
    root,
    target,
    String(maxBytes),
  ];
}
