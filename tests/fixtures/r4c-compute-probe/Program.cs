using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

internal static class Probe
{
    private static readonly JsonSerializerOptions Json = new() { PropertyNameCaseInsensitive = true };

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting
    {
        public long User, Kernel, PeriodUser, PeriodKernel;
        public uint PageFaults, Total, Active, Terminated;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public nuint MinWorking, MaxWorking;
        public uint Active;
        public nuint Affinity;
        public uint Priority, Scheduling;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Counters { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits Basic;
        public Counters Counters;
        public nuint ProcessMemory, JobMemory, PeakProcess, PeakJob;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(nint job, int type, out Accounting value, uint size, nint returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(nint job, int type, out ExtendedLimits value, uint size, nint returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessInJob(nint process, nint job, out bool result);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(nint job, int type, nint value, uint size, nint returned);

    private static string JobMembers(nint job)
    {
        nint buffer = Marshal.AllocHGlobal(8 + 16 * IntPtr.Size);
        try
        {
            if (!QueryInformationJobObject(job, 3, buffer, (uint)(8 + 16 * IntPtr.Size), 0)) return "query failed";
            int count = Marshal.ReadInt32(buffer, 4);
            var members = new List<string>();
            for (int i = 0; i < count; i++)
            {
                int pid = checked((int)Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size));
                try { using var p = Process.GetProcessById(pid); members.Add(pid + ":" + p.ProcessName); }
                catch (ArgumentException) { members.Add(pid + ":exited"); }
            }
            return string.Join(",", members);
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private static void Assert(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private static Task<long> Permit(CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        return Task.FromResult(Stopwatch.GetTimestamp() + 3 * Stopwatch.Frequency);
    }

    private static BuiltinMixedSource Make(string id, string format, byte[] bytes, Func<CancellationToken, Task<long>>? check = null,
        Action<TrackingStream>? opened = null)
    {
        return new(id, new MixedInput(format, bytes.Length, SHA256.HashData(bytes), _ =>
        {
            var stream = new TrackingStream(bytes);
            opened?.Invoke(stream);
            return Task.FromResult<Stream>(stream);
        }, check ?? Permit));
    }

    private static async Task ExpectFailure(Func<Task> task, string description)
    {
        try { await task(); }
        catch (InvalidDataException) { return; }
        catch (UnauthorizedAccessException) { return; }
        catch (OperationCanceledException) { return; }
        throw new InvalidOperationException("expected rejection: " + description);
    }

    private static async Task Normal(Action<long> renew)
    {
        byte[] text = Enumerable.Repeat((byte)'a', 2 * BuiltinMixedCalculation.BlockBytes + 3).ToArray();
        Encoding.UTF8.GetBytes("synthetic-secret-marker").CopyTo(text, 17);
        text[BuiltinMixedCalculation.BlockBytes - 1] = (byte)'\n';
        text[BuiltinMixedCalculation.BlockBytes] = (byte)'\n';
        byte[] binary = [0, 10, 1, 10];
        var streams = new List<TrackingStream>();
        var sources = new[] { Make("opaque-1", "txt", text, opened: streams.Add), Make("opaque-2", "png", binary, opened: streams.Add) };
        byte[] key = RandomNumberGenerator.GetBytes(32), nonce = RandomNumberGenerator.GetBytes(12), tag = new byte[16];
        byte[] cipher = [];
        ReadOnlyMemory<byte> retained = default;
        int written = 0;
        try
        {
            await BuiltinMixedCalculation.ComputeAndWrite(sources, "txt", renew, (output, until, token) =>
            {
                token.ThrowIfCancellationRequested();
                Assert(Stopwatch.GetTimestamp() < until, "writer received expired deadline");
                Assert(streams.Count == 2 && streams.All(s => s.Disposed && s.Zeroed && s.AllReadBuffersZero), "input page or read buffer survived into encoding");
                retained = output;
                cipher = new byte[output.Length];
                using var aes = new AesGcm(key, 16);
                aes.Encrypt(nonce, output.Span, cipher, tag);
                written++;
                return Task.CompletedTask;
            }, CancellationToken.None);
            Assert(written == 1 && retained.Span.IndexOfAnyExcept((byte)0) == -1, "output not cleared after writer");
            byte[] plain = new byte[cipher.Length];
            try
            {
                using var aes = new AesGcm(key, 16);
                aes.Decrypt(nonce, cipher, tag, plain);
                string result = Encoding.UTF8.GetString(plain);
                Assert(result.Contains($"1\tTXT\t{text.Length}\t3\n", StringComparison.Ordinal), "incorrect text statistics");
                Assert(result.Contains($"2\tPNG\t{binary.Length}\t0\n", StringComparison.Ordinal), "incorrect binary statistics");
                Assert(!result.Contains("synthetic-secret-marker", StringComparison.Ordinal), "source text leaked into output");
            }
            finally { CryptographicOperations.ZeroMemory(plain); }
        }
        finally { CryptographicOperations.ZeroMemory(key); CryptographicOperations.ZeroMemory(cipher); }
    }

    private static async Task Unit()
    {
        await Normal(_ => { });
        byte[] data = Encoding.UTF8.GetBytes("synthetic\n");
        var source = Make("one", "txt", data);
        int writes = 0;
        Task Writer(ReadOnlyMemory<byte> _, long __, CancellationToken ___) { writes++; return Task.CompletedTask; }
        Task Run(params BuiltinMixedSource[] input) => BuiltinMixedCalculation.ComputeAndWrite(input, "txt", _ => { }, Writer, CancellationToken.None);

        await ExpectFailure(() => Run(source, source), "duplicate source ID");
        await ExpectFailure(() => Run(source with { Input = source.Input with { ExpectedHash = new byte[32] } }), "wrong hash");
        await ExpectFailure(() => Run(source with { Input = source.Input with { Length = 0 } }), "zero length");
        var over = Enumerable.Range(0, 5).Select(i => source with { Id = i.ToString(), Input = source.Input with { Length = BuiltinMixedCalculation.MaxInputBytes } }).ToArray();
        await ExpectFailure(() => Run(over), "aggregate byte limit");
        await ExpectFailure(() => Run(source with { Input = source.Input with { Format = "command" } }), "invalid format");
        await ExpectFailure(() => BuiltinMixedCalculation.ComputeAndWrite([source], "exe", _ => { }, Writer, CancellationToken.None), "invalid output");
        var tooShort = source with { Input = source.Input with { Open = _ => Task.FromResult<Stream>(new TrackingStream(data[..2], reportedLength: data.Length)) } };
        var tooLong = source with { Input = source.Input with { Open = _ => Task.FromResult<Stream>(new TrackingStream([.. data, 42], reportedLength: data.Length)) } };
        await ExpectFailure(() => Run(tooShort), "early EOF despite declared length");
        await ExpectFailure(() => Run(tooLong), "extra bytes despite declared length");

        TrackingStream? readStream = null;
        var revoked = Make("revoke", "txt", data, token =>
        {
            token.ThrowIfCancellationRequested();
            if (readStream?.ReadCount > 0) throw new UnauthorizedAccessException("synthetic revoked after read");
            return Permit(token);
        }, opened: stream => readStream = stream);
        await ExpectFailure(() => Run(revoked), "revocation immediately after read");
        Assert(readStream is { Disposed: true, Zeroed: true, AllReadBuffersZero: true }, "failure did not clear source buffers");

        int earlyOpen = 0;
        long firstDeadline = Stopwatch.GetTimestamp() + Stopwatch.Frequency / 4;
        var first = Make("first", "txt", data, _ => Task.FromResult(firstDeadline), _ => earlyOpen++);
        var second = Make("second", "txt", data, async token => { await Task.Delay(450, token); return Stopwatch.GetTimestamp() + 3 * Stopwatch.Frequency; });
        await ExpectFailure(() => Run(first, second), "another source or delayed response extended first deadline");
        Assert(earlyOpen == 0, "opened source after first deadline expired");

        TrackingStream? beforeWriterStream = null;
        int checksAfterDispose = 0;
        var beforeWriter = Make("prewrite", "txt", data, token =>
        {
            if (beforeWriterStream?.Disposed == true && ++checksAfterDispose == 2)
                throw new UnauthorizedAccessException("synthetic revoke before writer");
            return Permit(token);
        }, opened: stream => beforeWriterStream = stream);
        await ExpectFailure(() => Run(beforeWriter), "revocation before handing output to writer");
        Assert(checksAfterDispose == 2 && writes == 0, "writer admitted after final recheck failed");

        byte[] expected = SHA256.HashData(data);
        var fixedHash = new BuiltinMixedSource("fixed", new MixedInput("txt", data.Length, expected, _ =>
        {
            CryptographicOperations.ZeroMemory(expected);
            return Task.FromResult<Stream>(new TrackingStream(data));
        }, Permit));
        await Run(fixedHash);
        Assert(writes == 1, "hash was not snapshotted before open or a rejected case wrote output");

        ReadOnlyMemory<byte> failedOutput = default;
        try
        {
            await BuiltinMixedCalculation.ComputeAndWrite([source], "txt", _ => { }, (output, _, _) =>
            {
                failedOutput = output;
                throw new IOException("synthetic writer failure");
            }, CancellationToken.None);
            throw new InvalidOperationException("writer failure ignored");
        }
        catch (IOException) { }
        Assert(!failedOutput.IsEmpty && failedOutput.Span.IndexOfAnyExcept((byte)0) == -1, "output not cleared after writer failure");
        Console.WriteLine(JsonSerializer.Serialize(new { unit = "passed", noSourceContentInOutput = true, duplicateIdRejected = true,
            wrongHashRejected = true, lengthAndTotalLimitsRejected = true, lyingStreamLengthRejected = true, invalidFormatsRejected = true,
            postReadRevokeRejected = true, preWriterRevokeRejected = true, earlyDeadlineRejected = true, fixedHashSnapshot = true,
            inputAndOutputBuffersCleared = true, syntheticOnly = true }));
    }

    private static nint UseOriginalJob(string nativeDll)
    {
        Assembly runtime = Assembly.LoadFrom(Path.GetFullPath(nativeDll));
        Type program = runtime.GetType("Program", true)!;
        program.GetMethod("LimitResources", BindingFlags.NonPublic | BindingFlags.Static)!.Invoke(null, null);
        return (nint)program.GetField("resourceJob", BindingFlags.NonPublic | BindingFlags.Static)!.GetValue(null)!;
    }

    private static Process StartOriginalWatchdog(string nativeDll, string watchdogLog, bool createNoWindow, bool apphost)
    {
        string executable = apphost ? Path.ChangeExtension(Path.GetFullPath(nativeDll), ".exe") : Environment.ProcessPath!;
        var start = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = createNoWindow, RedirectStandardInput = true };
        if (!apphost) start.ArgumentList.Add(Path.GetFullPath(nativeDll));
        start.ArgumentList.Add("--watchdog");
        start.ArgumentList.Add(Environment.ProcessId.ToString());
        start.ArgumentList.Add(Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks.ToString());
        start.ArgumentList.Add(Path.GetFullPath(watchdogLog));
        return Process.Start(start) ?? throw new InvalidOperationException("watchdog did not start");
    }

    private static (Accounting, ExtendedLimits) JobState(nint job, Process watchdog)
    {
        if (!QueryInformationJobObject(job, 1, out Accounting accounting, (uint)Marshal.SizeOf<Accounting>(), 0) ||
            !QueryInformationJobObject(job, 9, out ExtendedLimits limits, (uint)Marshal.SizeOf<ExtendedLimits>(), 0) ||
            !IsProcessInJob(Process.GetCurrentProcess().Handle, job, out bool brokerInJob) ||
            !IsProcessInJob(watchdog.Handle, job, out bool guardInJob)) throw new Win32Exception(Marshal.GetLastWin32Error());
        Assert(brokerInJob && guardInJob && limits.Basic.Active == 2 && limits.JobMemory == 256 * 1024 * 1024,
            $"original two-process Job limits were not active: broker={brokerInJob} guard={guardInJob} total={accounting.Total} active={accounting.Active} terminated={accounting.Terminated} limit={limits.Basic.Active} memory={limits.JobMemory} members={JobMembers(job)}");
        return (accounting, limits);
    }

    private static async Task Broker(string mode, string nativeDll, string watchdogLog, bool createNoWindow, bool apphost)
    {
        nint job = UseOriginalJob(nativeDll);
        using Process watchdog = StartOriginalWatchdog(nativeDll, watchdogLog, createNoWindow, apphost);
        var (accounting, limits) = JobState(job, watchdog);
        void Renew(long deadline) { watchdog.StandardInput.WriteLine(deadline); watchdog.StandardInput.Flush(); }
        Renew(Stopwatch.GetTimestamp() + 2 * Stopwatch.Frequency);
        Console.WriteLine(JsonSerializer.Serialize(new { kind = "READY", pid = Environment.ProcessId, brokerBirth = Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks, watchdogPid = watchdog.Id,
            watchdogBirth = watchdog.StartTime.ToUniversalTime().Ticks, activeInJob = accounting.Active,
            members = JobMembers(job), activeLimit = limits.Basic.Active, jobMemoryLimit = (ulong)limits.JobMemory, createNoWindow, apphost }));
        Console.Out.Flush();
        if (mode == "normal")
        {
            await Normal(Renew);
            (accounting, limits) = JobState(job, watchdog);
            Console.WriteLine(JsonSerializer.Serialize(new { kind = "NORMAL_DONE", activeInJob = accounting.Active, members = JobMembers(job), peakJobBytes = (ulong)limits.PeakJob, outputVerified = true }));
            Console.Out.Flush();
            // Exit directly: closing watchdog stdin first tells it to kill the broker.
            Environment.Exit(0);
            return;
        }

        byte[] bytes = Encoding.UTF8.GetBytes("synthetic stalled input");
        var input = new BuiltinMixedSource("stalled", new MixedInput("txt", bytes.Length, SHA256.HashData(bytes), _ =>
            Task.FromResult<Stream>(new TrackingStream(bytes, stall: () =>
            {
                var (during, _) = JobState(job, watchdog);
                Console.WriteLine(JsonSerializer.Serialize(new { kind = "STALL", tick = Stopwatch.GetTimestamp(), activeInJob = during.Active, members = JobMembers(job) }));
                Console.Out.Flush();
                Thread.Sleep(Timeout.Infinite);
            })), _ => Task.FromResult(Stopwatch.GetTimestamp() + 2 * Stopwatch.Frequency)));
        await BuiltinMixedCalculation.ComputeAndWrite([input], "txt", Renew,
            (_, _, _) => throw new InvalidOperationException("stalled computation wrote output"), CancellationToken.None);
        throw new InvalidOperationException("stalled computation returned");
    }

    private static async Task<(object Evidence, bool Strict)> RunBroker(string mode, string nativeDll, string log, bool createNoWindow, bool apphost)
    {
        await File.WriteAllTextAsync(log, "");
        var start = new ProcessStartInfo(Environment.ProcessPath!) { UseShellExecute = false, CreateNoWindow = false, RedirectStandardOutput = true, RedirectStandardError = true };
        start.ArgumentList.Add(Assembly.GetExecutingAssembly().Location);
        start.ArgumentList.Add("--broker"); start.ArgumentList.Add(mode); start.ArgumentList.Add(nativeDll); start.ArgumentList.Add(log);
        start.ArgumentList.Add(apphost ? "apphost" : createNoWindow ? "hidden" : "inherited-console");
        using Process broker = Process.Start(start) ?? throw new InvalidOperationException("broker fixture did not start");
        Task<string> stderr = broker.StandardError.ReadToEndAsync();
        string readyLine = (await broker.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15))) ?? throw new InvalidOperationException("no broker ready: " + await stderr);
        using JsonDocument ready = JsonDocument.Parse(readyLine);
        Assert(ready.RootElement.GetProperty("kind").GetString() == "READY", "bad broker ready: " + readyLine);
        int guardPid = ready.RootElement.GetProperty("watchdogPid").GetInt32();
        long guardBirth = ready.RootElement.GetProperty("watchdogBirth").GetInt64();
        string actionLine = (await broker.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15))) ?? throw new InvalidOperationException("no broker action");
        using JsonDocument action = JsonDocument.Parse(actionLine);
        if (mode == "normal") Assert(action.RootElement.GetProperty("kind").GetString() == "NORMAL_DONE", "normal compute did not complete");
        else Assert(action.RootElement.GetProperty("kind").GetString() == "STALL", "stall not reached");
        long stallTick = mode == "stall" ? action.RootElement.GetProperty("tick").GetInt64() : 0;
        await broker.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));
        long exitedTick = Stopwatch.GetTimestamp();
        string tail = await broker.StandardOutput.ReadToEndAsync();
        string errors = await stderr;
        Assert(string.IsNullOrWhiteSpace(errors), "unexpected broker error output: " + errors);
        if (mode == "normal") Assert(string.IsNullOrWhiteSpace(tail), "unexpected normal broker output: " + tail);
        else if (!string.IsNullOrWhiteSpace(tail))
        {
            using JsonDocument watchdogLine = JsonDocument.Parse(tail.Trim());
            Assert(watchdogLine.RootElement.GetProperty("kind").GetString() == "WATCHDOG_EXPIRED" &&
                watchdogLine.RootElement.GetProperty("facts").GetProperty("parentId").GetInt32() == broker.Id, "unexpected watchdog stdout");
        }
        double elapsedMs = mode == "stall" ? (exitedTick - stallTick) * 1000.0 / Stopwatch.Frequency : 0;
        if (mode == "normal") Assert(broker.ExitCode == 0, "normal broker failed");
        else
        {
            Assert(broker.ExitCode != 0 && elapsedMs < 3500, "watchdog failed to stop stalled broker in time");
            Assert(File.Exists(log) && (await File.ReadAllTextAsync(log)).Contains("WATCHDOG_EXPIRED", StringComparison.Ordinal), "original watchdog expiry not recorded");
        }
        bool guardExited;
        try
        {
            using Process guard = Process.GetProcessById(guardPid);
            guardExited = guard.StartTime.ToUniversalTime().Ticks != guardBirth || guard.HasExited;
        }
        catch (ArgumentException) { guardExited = true; }
        Assert(guardExited, "same original watchdog still active after broker exit");
        int initialCount = ready.RootElement.GetProperty("activeInJob").GetInt32();
        int duringCount = action.RootElement.GetProperty("activeInJob").GetInt32();
        string initialMembers = ready.RootElement.GetProperty("members").GetString()!;
        string duringMembers = action.RootElement.GetProperty("members").GetString()!;
        int initialMemberCount = initialMembers.Split(',', StringSplitOptions.RemoveEmptyEntries).Length;
        int duringMemberCount = duringMembers.Split(',', StringSplitOptions.RemoveEmptyEntries).Length;
        bool strict = initialCount == 2 && duringCount == 2 && initialMemberCount == 2 && duringMemberCount == 2;
        return (new { mode, brokerPid = broker.Id, brokerBirth = ready.RootElement.GetProperty("brokerBirth").GetInt64(), watchdogPid = guardPid, guardBirth, broker.ExitCode,
            createNoWindow, apphost, initialActiveInJob = initialCount, duringActiveInJob = duringCount,
            initialMembers, duringMembers, initialMemberCount, duringMemberCount, observedStrictTwoProcesses = strict,
            activeLimit = ready.RootElement.GetProperty("activeLimit").GetInt32(), jobMemoryLimit = ready.RootElement.GetProperty("jobMemoryLimit").GetUInt64(),
            guardExited, stallToBrokerExitMs = elapsedMs,
            peakJobBytes = mode == "normal" ? action.RootElement.GetProperty("peakJobBytes").GetUInt64() : 0UL,
            syntheticAuthority = true, actualKrs = false }, strict);
    }

    private static async Task Main(string[] args)
    {
        if (args is ["--broker", var mode, var nativeDll, var log, var window])
        {
            await Broker(mode, nativeDll, log, window is "hidden" or "apphost", window == "apphost");
            return;
        }
        if (args is [var command, var dll, var directory] && command is "--job-production" or "--job-apphost" or "--job-gui" or "--job-inherited-console")
        {
            Directory.CreateDirectory(directory);
            bool apphost = command is "--job-apphost" or "--job-gui";
            bool createNoWindow = command != "--job-inherited-console";
            string prefix = command == "--job-gui" ? "gui-apphost-start" : apphost ? "apphost-start" : createNoWindow ? "production-start" : "inherited-console";
            var (normal, normalStrict) = await RunBroker("normal", dll, Path.Combine(directory, prefix + "-watchdog-normal.jsonl"), createNoWindow, apphost);
            var (stall, stallStrict) = await RunBroker("stall", dll, Path.Combine(directory, prefix + "-watchdog-stall.jsonl"), createNoWindow, apphost);
            static string HashFile(string path) { using var stream = File.OpenRead(path); return Convert.ToHexStringLower(SHA256.HashData(stream)); }
            static int Subsystem(string path)
            {
                using var reader = new BinaryReader(File.OpenRead(path));
                reader.BaseStream.Position = 0x3c;
                int pe = reader.ReadInt32();
                reader.BaseStream.Position = pe + 24 + 68;
                return reader.ReadUInt16();
            }
            string source = Path.GetFullPath("apps/zhiheng/native/ProtectedRuntime/BuiltinMixedCalculation.cs");
            string host = Path.ChangeExtension(Path.GetFullPath(dll), ".exe");
            if (command == "--job-gui") Assert(Subsystem(host) == 2, "GUI test apphost is not PE subsystem 2");
            string evidence = JsonSerializer.Serialize(new { observedAt = DateTimeOffset.UtcNow, nativeDll = Path.GetFullPath(dll),
                nativeSha256 = HashFile(dll), probeDll = Assembly.GetExecutingAssembly().Location, probeSha256 = HashFile(Assembly.GetExecutingAssembly().Location),
                apphost = host, apphostSha256 = HashFile(host), apphostPeSubsystem = Subsystem(host),
                coreSource = source, coreSourceSha256 = HashFile(source),
                scope = "source-linked synthetic probe; native LimitResources and --watchdog; AES-GCM in-memory writer; not a real KRS or product task",
                normal, stall }, new JsonSerializerOptions { WriteIndented = true });
            await File.WriteAllTextAsync(Path.Combine(directory, prefix + "-compute-job.json"), evidence);
            Console.WriteLine(evidence);
            if (!normalStrict || !stallStrict) Environment.ExitCode = 2;
            return;
        }
        await Unit();
    }

    private sealed class TrackingStream : Stream
    {
        private readonly byte[] bytes;
        private readonly Action? stall;
        private readonly long reportedLength;
        private long position;
        private readonly List<Memory<byte>> readBuffers = [];
        public bool Disposed { get; private set; }
        public bool Zeroed => bytes.AsSpan().IndexOfAnyExcept((byte)0) == -1;
        public bool AllReadBuffersZero => readBuffers.All(buffer => buffer.Span.IndexOfAnyExcept((byte)0) == -1);
        public int ReadCount { get; private set; }
        public TrackingStream(byte[] input, Action? stall = null, long? reportedLength = null) { bytes = input.ToArray(); this.stall = stall; this.reportedLength = reportedLength ?? bytes.Length; }
        public override bool CanRead => !Disposed;
        public override bool CanSeek => !Disposed;
        public override bool CanWrite => false;
        public override long Length => reportedLength;
        public override long Position { get => position; set => position = value; }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken token = default)
        {
            token.ThrowIfCancellationRequested();
            readBuffers.Add(buffer); ReadCount++; stall?.Invoke();
            int length = (int)Math.Min(buffer.Length, bytes.Length - position);
            bytes.AsMemory((int)position, length).CopyTo(buffer);
            position += length;
            return ValueTask.FromResult(length);
        }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void Flush() { }
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        protected override void Dispose(bool disposing) { CryptographicOperations.ZeroMemory(bytes); Disposed = true; base.Dispose(disposing); }
    }
}
