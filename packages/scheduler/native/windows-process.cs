using System;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

internal static class WindowsProcess
{
    private const uint ProcessTerminate = 0x0001;
    private const uint ProcessQueryLimitedInformation = 0x1000;
    private const uint Synchronize = 0x00100000;
    private const uint WaitObject0 = 0;
    private const uint WaitTimeout = 258;
    private const uint WaitFailed = 0xFFFFFFFF;
    private const uint ErrorInvalidParameter = 87;

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, int processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetProcessTimes(
        IntPtr handle, out long creationTime, out long exitTime,
        out long kernelTime, out long userTime);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateProcess(IntPtr handle, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetExitCodeProcess(IntPtr handle, out uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr handle);

    private sealed class Options
    {
        public string Action;
        public int Pid;
        public string Birth;
    }

    private sealed class Result
    {
        public readonly string Json;
        public readonly int ExitCode;

        public Result(string json, int exitCode)
        {
            Json = json;
            ExitCode = exitCode;
        }
    }

    private sealed class JsonObject
    {
        private readonly StringBuilder builder = new StringBuilder();
        private bool first = true;

        public JsonObject()
        {
            builder.Append('{');
        }

        private void Field(string name)
        {
            if (!first)
            {
                builder.Append(',');
            }
            first = false;
            AppendQuoted(builder, name);
            builder.Append(':');
        }

        public JsonObject String(string name, string value)
        {
            Field(name);
            if (value == null)
            {
                builder.Append("null");
            }
            else
            {
                AppendQuoted(builder, value);
            }
            return this;
        }

        public JsonObject Number(string name, long value)
        {
            Field(name);
            builder.Append(value.ToString(CultureInfo.InvariantCulture));
            return this;
        }

        public JsonObject NullableNumber(string name, uint? value)
        {
            Field(name);
            if (value.HasValue)
            {
                builder.Append(value.Value.ToString(CultureInfo.InvariantCulture));
            }
            else
            {
                builder.Append("null");
            }
            return this;
        }

        public string Finish()
        {
            builder.Append('}');
            return builder.ToString();
        }
    }

    private static void AppendQuoted(StringBuilder builder, string value)
    {
        builder.Append('"');
        foreach (char character in value)
        {
            switch (character)
            {
                case '"': builder.Append("\\\""); break;
                case '\\': builder.Append("\\\\"); break;
                case '\b': builder.Append("\\b"); break;
                case '\f': builder.Append("\\f"); break;
                case '\n': builder.Append("\\n"); break;
                case '\r': builder.Append("\\r"); break;
                case '\t': builder.Append("\\t"); break;
                default:
                    if (character < 0x20)
                    {
                        builder.Append("\\u");
                        builder.Append(((int)character).ToString("x4", CultureInfo.InvariantCulture));
                    }
                    else
                    {
                        builder.Append(character);
                    }
                    break;
            }
        }
        builder.Append('"');
    }

    private static bool IsAsciiDigits(string value)
    {
        if (String.IsNullOrEmpty(value))
        {
            return false;
        }
        foreach (char character in value)
        {
            if (character < '0' || character > '9')
            {
                return false;
            }
        }
        return true;
    }

    private static bool TryParseArguments(string[] args, out Options options)
    {
        options = null;
        string action = null;
        string pidText = null;
        string birth = null;
        for (int i = 0; i < args.Length; i++)
        {
            string key = args[i];
            if (i + 1 >= args.Length)
            {
                return false;
            }
            string value = args[++i];
            if (key == "--action" && action == null)
            {
                action = value;
            }
            else if (key == "--pid" && pidText == null)
            {
                pidText = value;
            }
            else if (key == "--birth" && birth == null)
            {
                birth = value;
            }
            else
            {
                return false;
            }
        }

        int pid;
        if ((action != "snapshot" && action != "stop") ||
            !IsAsciiDigits(pidText) ||
            !Int32.TryParse(pidText, NumberStyles.None, CultureInfo.InvariantCulture, out pid) ||
            pid < 1 ||
            (birth != null && !IsAsciiDigits(birth)) ||
            (action == "stop" && birth == null))
        {
            return false;
        }
        options = new Options { Action = action, Pid = pid, Birth = birth };
        return true;
    }

    private static Result ErrorResult(string code, int exitCode, int? pid, uint? nativeError)
    {
        JsonObject json = new JsonObject().String("error", code);
        if (pid.HasValue)
        {
            json.Number("pid", pid.Value);
        }
        if (nativeError.HasValue)
        {
            json.Number("nativeError", nativeError.Value);
        }
        return new Result(json.Finish(), exitCode);
    }

    private static Result Perform(IntPtr handle, Options options)
    {
        long creationTime;
        long exitTime;
        long kernelTime;
        long userTime;
        if (!GetProcessTimes(handle, out creationTime, out exitTime, out kernelTime, out userTime))
        {
            uint error = unchecked((uint)Marshal.GetLastWin32Error());
            return ErrorResult("PROCESS_BIRTH_UNAVAILABLE", 1, options.Pid, error);
        }
        string birth = creationTime.ToString(CultureInfo.InvariantCulture);
        if (options.Action == "snapshot")
        {
            string snapshot = new JsonObject()
                .Number("pid", options.Pid)
                .String("birth", birth)
                .Finish();
            return new Result(snapshot, 0);
        }
        if (!String.Equals(birth, options.Birth, StringComparison.Ordinal))
        {
            string reused = new JsonObject()
                .String("status", "stopped")
                .String("action", "pid-reused-left-alone")
                .Number("pid", options.Pid)
                .String("birth", birth)
                .String("expectedBirth", options.Birth)
                .Finish();
            return new Result(reused, 0);
        }

        uint wait = WaitForSingleObject(handle, 0);
        if (wait == WaitFailed)
        {
            uint error = unchecked((uint)Marshal.GetLastWin32Error());
            return ErrorResult("PROCESS_WAIT_FAILED", 1, options.Pid, error);
        }
        string operation = "native-exit-observed";
        if (wait == WaitTimeout)
        {
            if (!TerminateProcess(handle, 130))
            {
                uint error = unchecked((uint)Marshal.GetLastWin32Error());
                return ErrorResult("PROCESS_TERMINATION_UNCONFIRMED", 1, options.Pid, error);
            }
            operation = "native-termination";
            wait = WaitForSingleObject(handle, 5000);
            if (wait == WaitFailed)
            {
                uint error = unchecked((uint)Marshal.GetLastWin32Error());
                return ErrorResult("PROCESS_WAIT_FAILED", 1, options.Pid, error);
            }
        }

        uint nativeExit;
        bool haveExitCode = GetExitCodeProcess(handle, out nativeExit);
        uint exitError = haveExitCode ? 0 : unchecked((uint)Marshal.GetLastWin32Error());
        uint? exitCode = haveExitCode ? (uint?)nativeExit : null;
        string status = wait == WaitObject0 ? "stopped" : "unconfirmed";
        JsonObject response = new JsonObject()
            .String("status", status)
            .String("action", operation)
            .Number("pid", options.Pid)
            .String("birth", birth)
            .String("expectedBirth", options.Birth)
            .Number("waitResult", wait)
            .NullableNumber("exitCode", exitCode);
        if (!haveExitCode)
        {
            response.String("error", "GET_EXIT_CODE_FAILED")
                .Number("nativeError", exitError);
        }
        else if (wait != WaitObject0 && wait != WaitTimeout)
        {
            response.String("error", "WAIT_UNEXPECTED_RESULT");
        }
        else if (wait == WaitTimeout)
        {
            response.String("error", "PROCESS_TERMINATION_UNCONFIRMED");
        }
        return new Result(response.Finish(), wait == WaitObject0 && haveExitCode ? 0 : 1);
    }

    private static Result Execute(Options options)
    {
        uint access = ProcessQueryLimitedInformation | Synchronize;
        if (options.Action == "stop")
        {
            access |= ProcessTerminate;
        }
        IntPtr handle = OpenProcess(access, false, options.Pid);
        if (handle == IntPtr.Zero)
        {
            uint error = unchecked((uint)Marshal.GetLastWin32Error());
            if (options.Action == "stop" && error == ErrorInvalidParameter)
            {
                string absent = new JsonObject()
                    .String("status", "stopped")
                    .String("action", "native-process-absent")
                    .Number("pid", options.Pid)
                    .String("expectedBirth", options.Birth)
                    .Number("nativeError", error)
                    .Finish();
                return new Result(absent, 0);
            }
            return ErrorResult("PROCESS_HANDLE_UNAVAILABLE", 1, options.Pid, error);
        }

        Result result;
        bool closeFailed = false;
        uint closeError = 0;
        try
        {
            result = Perform(handle, options);
        }
        finally
        {
            if (!CloseHandle(handle))
            {
                closeFailed = true;
                closeError = unchecked((uint)Marshal.GetLastWin32Error());
            }
        }
        if (closeFailed)
        {
            return ErrorResult("PROCESS_HANDLE_CLOSE_FAILED", 1, options.Pid, closeError);
        }
        return result;
    }

    private static int Main(string[] args)
    {
        Result result;
        try
        {
            Options options;
            result = TryParseArguments(args, out options)
                ? Execute(options)
                : ErrorResult("INVALID_ARGUMENTS", 2, null, null);
        }
        catch (Exception)
        {
            result = ErrorResult("INTERNAL_ERROR", 1, null, null);
        }
        Console.Out.WriteLine(result.Json);
        return result.ExitCode;
    }
}
