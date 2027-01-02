using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

internal static class WindowsFiniteProcessExecutor
{
    private const uint GenericRead = 0x80000000;
    private const uint GenericWrite = 0x40000000;
    private const uint FileShareRead = 0x00000001;
    private const uint FileShareWrite = 0x00000002;
    private const uint FileShareDelete = 0x00000004;
    private const uint CreateAlways = 2;
    private const uint OpenExisting = 3;
    private const uint FileAttributeNormal = 0x00000080;
    private const uint StartfUseStdHandles = 0x00000100;
    private const uint CreateNoWindow = 0x08000000;
    private const uint HandleFlagInherit = 0x00000001;
    private const int MaxFieldBytes = 16 * 1024 * 1024;
    private const int MaxFields = 4096;

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public int cb;
        public IntPtr lpReserved;
        public IntPtr lpDesktop;
        public IntPtr lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessW(
        string applicationName,
        StringBuilder commandLine,
        IntPtr processAttributes,
        IntPtr threadAttributes,
        bool inheritHandles,
        uint creationFlags,
        IntPtr environment,
        string currentDirectory,
        ref StartupInfo startupInfo,
        out ProcessInformation processInformation);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(
        string fileName,
        uint desiredAccess,
        uint shareMode,
        IntPtr securityAttributes,
        uint creationDisposition,
        uint flagsAndAttributes,
        IntPtr templateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    private static void Close(ref IntPtr handle)
    {
        if (handle != IntPtr.Zero)
        {
            CloseHandle(handle);
            handle = IntPtr.Zero;
        }
    }

    private static string Quote(string value)
    {
        var result = new StringBuilder();
        result.Append('"');
        var backslashes = 0;
        foreach (var character in value)
        {
            if (character == '\\')
            {
                backslashes += 1;
                continue;
            }
            if (character == '"')
            {
                result.Append('\\', backslashes * 2 + 1);
                result.Append('"');
                backslashes = 0;
                continue;
            }
            if (backslashes > 0)
            {
                result.Append('\\', backslashes);
                backslashes = 0;
            }
            result.Append(character);
        }
        if (backslashes > 0) result.Append('\\', backslashes * 2);
        result.Append('"');
        return result.ToString();
    }

    private static string[] ReadRequest(string path)
    {
        using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
        using (var reader = new BinaryReader(stream, Encoding.UTF8))
        {
            var count = reader.ReadInt32();
            if (count < 4 || count > MaxFields) throw new InvalidDataException("invalid field count");
            var fields = new string[count];
            for (var index = 0; index < count; index += 1)
            {
                var length = reader.ReadInt32();
                if (length < 0 || length > MaxFieldBytes) throw new InvalidDataException("invalid field length");
                fields[index] = Encoding.UTF8.GetString(reader.ReadBytes(length));
            }
            return fields;
        }
    }

    public static int Main(string[] args)
    {
        if (args.Length != 1) return 126;
        string[] fields;
        try
        {
            fields = ReadRequest(args[0]);
        }
        catch
        {
            return 126;
        }

        var command = fields[0];
        var argumentCount = fields.Length - 4;
        var inputPath = fields[1 + argumentCount];
        var stdoutPath = fields[2 + argumentCount];
        var stderrPath = fields[3 + argumentCount];
        var commandLine = new StringBuilder();
        commandLine.Append(Quote(command));
        for (var index = 0; index < argumentCount; index += 1)
        {
            commandLine.Append(' ');
            commandLine.Append(Quote(fields[1 + index]));
        }

        var stdinHandle = IntPtr.Zero;
        var stdoutHandle = IntPtr.Zero;
        var stderrHandle = IntPtr.Zero;
        try
        {
            if (inputPath.Length > 0)
            {
                stdinHandle = CreateFileW(inputPath, GenericRead, FileShareRead, IntPtr.Zero, OpenExisting, FileAttributeNormal, IntPtr.Zero);
            }
            else
            {
                stdinHandle = CreateFileW("NUL", GenericRead, FileShareRead | FileShareWrite, IntPtr.Zero, OpenExisting, FileAttributeNormal, IntPtr.Zero);
            }
            stdoutHandle = CreateFileW(
                stdoutPath,
                GenericWrite,
                FileShareRead | FileShareWrite | FileShareDelete,
                IntPtr.Zero,
                CreateAlways,
                FileAttributeNormal,
                IntPtr.Zero);
            stderrHandle = CreateFileW(
                stderrPath,
                GenericWrite,
                FileShareRead | FileShareWrite | FileShareDelete,
                IntPtr.Zero,
                CreateAlways,
                FileAttributeNormal,
                IntPtr.Zero);
            if (stdinHandle == new IntPtr(-1) || stdoutHandle == new IntPtr(-1) || stderrHandle == new IntPtr(-1))
            {
                throw new IOException("could not open standard handles");
            }
            if (!SetHandleInformation(stdinHandle, HandleFlagInherit, HandleFlagInherit)
                || !SetHandleInformation(stdoutHandle, HandleFlagInherit, HandleFlagInherit)
                || !SetHandleInformation(stderrHandle, HandleFlagInherit, HandleFlagInherit))
            {
                throw new IOException("could not make standard handles inheritable");
            }

            var startup = new StartupInfo();
            startup.cb = Marshal.SizeOf(typeof(StartupInfo));
            startup.dwFlags = (int)StartfUseStdHandles;
            startup.hStdInput = stdinHandle;
            startup.hStdOutput = stdoutHandle;
            startup.hStdError = stderrHandle;
            ProcessInformation process;
            if (!CreateProcessW(
                null,
                commandLine,
                IntPtr.Zero,
                IntPtr.Zero,
                true,
                CreateNoWindow,
                IntPtr.Zero,
                null,
                ref startup,
                out process))
            {
                throw new IOException("CreateProcessW failed with error " + Marshal.GetLastWin32Error());
            }
            try
            {
                WaitForSingleObject(process.hProcess, 0xFFFFFFFF);
                uint exitCode;
                if (!GetExitCodeProcess(process.hProcess, out exitCode)) exitCode = 125;
                return unchecked((int)exitCode);
            }
            finally
            {
                Close(ref process.hThread);
                Close(ref process.hProcess);
            }
        }
        catch (Exception error)
        {
            try
            {
                using (var writer = new StreamWriter(stderrPath, false, new UTF8Encoding(false)))
                {
                    writer.Write(error.Message);
                }
            }
            catch
            {
                // The launcher's original error remains the exit code.
            }
            return 127;
        }
        finally
        {
            Close(ref stdinHandle);
            Close(ref stdoutHandle);
            Close(ref stderrHandle);
        }
    }
}
