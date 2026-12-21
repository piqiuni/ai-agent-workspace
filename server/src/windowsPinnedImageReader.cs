using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class SovrelWindowsPinnedImageReader
{
    public sealed class Result
    {
        public int Code;
        public string RootB64;
        public string TargetB64;
        public string DataB64;
    }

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

    public static Result Read(string rootArg, string targetArg, long maxBytes)
    {
        Result result = new Result();
        result.Code = 11;
        try
        {
            if (maxBytes <= 0) return result;
            string rootB64;
            string targetB64;
            string dataB64;
            result.Code = ReadPinnedImage(rootArg, targetArg, maxBytes, out rootB64, out targetB64, out dataB64);
            if (result.Code == 0)
            {
                result.RootB64 = rootB64;
                result.TargetB64 = targetB64;
                result.DataB64 = dataB64;
            }
        }
        catch
        {
            result.Code = 11;
        }
        return result;
    }

    private static int ReadPinnedImage(
        string rootArg,
        string targetArg,
        long maxBytes,
        out string rootB64,
        out string targetB64,
        out string dataB64)
    {
        rootB64 = null;
        targetB64 = null;
        dataB64 = null;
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

            StringBuilder encoded = new StringBuilder((int)(((size + 2) / 3) * 4));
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
                encoded.Append(Convert.ToBase64String(buffer, 0, (int)read));
                remaining -= read;
            }
            rootB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(root));
            targetB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(target));
            dataB64 = encoded.ToString();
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

}
