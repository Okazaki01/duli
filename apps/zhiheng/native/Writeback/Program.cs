using Microsoft.Win32.SafeHandles;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

// A deliberately small, single-operation, inherited-stdio protocol. No request
// data is written to stderr, and the data file is never reopened after prepare.
internal static class Program
{
    private const int MaxLine = 1024 * 1024;
    private const int MaxBytes = 256 * 1024;
    private const int DeadlineSeconds = 30;
    private static string? operationId;
    private static string? nonce;
    private static bool writeStarted;
#if WRITEBACK_TESTING
    private static string? pauseAt;
#endif

    private static async Task<int> Main(string[] args)
    {
        try
        {
#if WRITEBACK_TESTING
            if (args.Length == 1 && (args[0] == "--test-pause-after-first-chunk" || args[0] == "--test-pause-after-flush"))
                pauseAt = args[0];
            else if (args.Length != 0)
                throw new Failure("ARGUMENT");
#else
            if (args.Length != 0) throw new Failure("ARGUMENT");
#endif
            var input = new LineReader(Console.OpenStandardInput());
            using var preparationTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(DeadlineSeconds));
            string? first = await input.ReadLineAsync(preparationTimeout.Token);
            if (first is null) return 0;
            var prepare = ParsePrepare(first);
            operationId = prepare.OperationId;
            nonce = prepare.Nonce;
            using var opened = await Task.Run(() => LockedFile.Open(prepare)).WaitAsync(preparationTimeout.Token);
            Send(new { v = 1, type = "ready", operationId, nonce, path = opened.Path, identity = opened.FileIdentity,
                parents = opened.Parents.Select(p => new { path = p.Path, identity = p.Identity }).ToArray(),
                sha256 = opened.BeforeHash, contentBase64 = Convert.ToBase64String(opened.Before), size = opened.Before.Length });

            using var commitTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(DeadlineSeconds));
            string? second = await input.ReadLineAsync(commitTimeout.Token);
            if (second is null) return 0;
            using var request = ParseObject(second);
            string action = GetString(request.RootElement, "action", 16);
            if (action == "release")
            {
                ValidateRelease(request.RootElement);
                return 0;
            }
            if (action != "commit") throw new Failure("PROTOCOL");
            var content = ParseCommit(request.RootElement, opened.BeforeHash);
            opened.Revalidate();
            Send(new { v = 1, type = "writing", operationId, nonce });
            writeStarted = true;
            opened.WriteAndVerify(content);
            string afterHash = Hash(content);
            Send(new { v = 1, type = "committed", operationId, nonce, identity = opened.FileIdentity, sha256 = afterHash, size = content.Length });
            using var releaseTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(DeadlineSeconds));
            string? last = await input.ReadLineAsync(releaseTimeout.Token);
            if (last is null) return 0;
            using var release = ParseObject(last);
            ValidateRelease(release.RootElement);
            return 0;
        }
        catch (OperationCanceledException) { SendError("TIMEOUT"); }
        catch (Failure failure) { SendError(failure.Code); }
        catch { SendError("IO"); }
        return 1;
    }

    private static void Send(object value)
    {
        Console.Out.WriteLine(JsonSerializer.Serialize(value));
        Console.Out.Flush();
    }

    private static void SendError(string code)
    {
        try
        {
            var error = new Dictionary<string, object> { ["v"] = 1, ["type"] = "error", ["code"] = "WRITEBACK_NATIVE_" + code,
                ["writeStarted"] = writeStarted };
            if (operationId is not null) error["operationId"] = operationId;
            if (nonce is not null) error["nonce"] = nonce;
            Send(error);
        }
        catch { /* The parent may already have closed stdout. */ }
    }

    private sealed class Failure(string code) : Exception { public string Code { get; } = code; }
    private sealed record Prepare(string OperationId, string Nonce, string Path, string[] DenyRoots);
    internal sealed record Identity(string volumeSerialNumber, string fileId);
    internal sealed record Parent(string Path, SafeFileHandle Handle, Identity Identity);

    private static Prepare ParsePrepare(string line)
    {
        using var json = ParseObject(line);
        var root = json.RootElement;
        Fields(root, "v", "action", "operationId", "nonce", "path", "denyRoots");
        Version(root);
        if (GetString(root, "action", 16) != "prepare") throw new Failure("PROTOCOL");
        string id = GetString(root, "operationId", 36);
        if (!Guid.TryParseExact(id, "D", out _)) throw new Failure("PROTOCOL");
        string token = GetString(root, "nonce", 64);
        if (!IsHex(token, 64)) throw new Failure("PROTOCOL");
        string path = ValidatePath(GetString(root, "path", 4096), true);
        var denyElement = root.GetProperty("denyRoots");
        if (denyElement.ValueKind != JsonValueKind.Array || denyElement.GetArrayLength() > 64) throw new Failure("PROTOCOL");
        var denyRoots = new List<string>();
        foreach (var item in denyElement.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String) throw new Failure("PROTOCOL");
            string? value = item.GetString();
            if (value is null || value.Length > 4096) throw new Failure("PROTOCOL");
            denyRoots.Add(ValidatePath(value, false));
        }
        return new Prepare(id, token, path, denyRoots.ToArray());
    }

    private static byte[] ParseCommit(JsonElement root, string beforeHash)
    {
        Fields(root, "v", "action", "operationId", "nonce", "expectedHash", "afterHash", "contentBase64");
        Version(root);
        MatchSession(root);
        string expected = GetString(root, "expectedHash", 64);
        string after = GetString(root, "afterHash", 64);
        string encoded = GetString(root, "contentBase64", ((MaxBytes + 2) / 3) * 4);
        if (!IsHex(expected, 64) || !IsHex(after, 64)) throw new Failure("PROTOCOL");
        byte[] bytes;
        try { bytes = Convert.FromBase64String(encoded); }
        catch (FormatException) { throw new Failure("PROTOCOL"); }
        if (bytes.Length > MaxBytes || Convert.ToBase64String(bytes) != encoded) throw new Failure("PROTOCOL");
        if (!string.Equals(expected, beforeHash, StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(after, Hash(bytes), StringComparison.OrdinalIgnoreCase)) throw new Failure("HASH");
        return bytes;
    }

    private static void ValidateRelease(JsonElement root)
    {
        Fields(root, "v", "action", "operationId", "nonce");
        Version(root);
        if (GetString(root, "action", 16) != "release") throw new Failure("PROTOCOL");
        MatchSession(root);
    }

    private static void MatchSession(JsonElement root)
    {
        if (GetString(root, "operationId", 36) != operationId || GetString(root, "nonce", 64) != nonce)
            throw new Failure("SESSION");
    }

    private static JsonDocument ParseObject(string line)
    {
        try
        {
            var json = JsonDocument.Parse(line, new JsonDocumentOptions { AllowTrailingCommas = false, CommentHandling = JsonCommentHandling.Disallow, MaxDepth = 4 });
            if (json.RootElement.ValueKind != JsonValueKind.Object) { json.Dispose(); throw new Failure("PROTOCOL"); }
            return json;
        }
        catch (JsonException) { throw new Failure("PROTOCOL"); }
    }

    private static void Fields(JsonElement root, params string[] fields)
    {
        var expected = new HashSet<string>(fields, StringComparer.Ordinal);
        foreach (var property in root.EnumerateObject()) if (!expected.Remove(property.Name)) throw new Failure("PROTOCOL");
        if (expected.Count != 0) throw new Failure("PROTOCOL");
    }

    private static void Version(JsonElement root)
    {
        if (root.GetProperty("v").ValueKind != JsonValueKind.Number || !root.GetProperty("v").TryGetInt32(out int v) || v != 1)
            throw new Failure("PROTOCOL");
    }

    private static string GetString(JsonElement root, string name, int limit)
    {
        if (!root.TryGetProperty(name, out var property) || property.ValueKind != JsonValueKind.String) throw new Failure("PROTOCOL");
        string? value = property.GetString();
        if (value is null || value.Length > limit) throw new Failure("PROTOCOL");
        return value;
    }

    private static bool IsHex(string value, int length) => value.Length == length && value.All(c =>
        (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'));
    private static string Hash(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));

    private static readonly HashSet<string> ForbiddenSegments = new(StringComparer.OrdinalIgnoreCase)
        { ".git", ".codex", ".ssh", ".aws", "node_modules", "Windows", "Program Files" };
    private static readonly string[] SensitiveNames = ["credential", "vault", "password", "secret", "token", "key"];
    private static readonly Regex DeviceName = new(@"^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|COM[1-9¹²³]|LPT[1-9¹²³])$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private static string ValidatePath(string value, bool target)
    {
        if (value.Length < 3 || value.Length > 4096 || !char.IsAsciiLetter(value[0]) || value[1] != ':' || value[2] != '\\' || value.Contains('/'))
            throw new Failure("PATH");
        string[] parts = value[3..].Split('\\');
        if (parts.Length == 1 && parts[0].Length == 0)
        {
            if (target) throw new Failure("PATH");
            return char.ToUpperInvariant(value[0]) + @":\";
        }
        foreach (string part in parts)
        {
            if (part.Length == 0 || part == "." || part == ".." || part.EndsWith(' ') || part.EndsWith('.') ||
                part.Any(c => c < 32 || c is '<' or '>' or ':' or '"' or '|' or '?' or '*')) throw new Failure("PATH");
            string stem = part.Split('.')[0].TrimEnd(' ', '.');
            if (DeviceName.IsMatch(stem) || (target && ForbiddenSegments.Contains(part))) throw new Failure("PATH");
        }
        if (target && (!parts[^1].EndsWith(".json", StringComparison.OrdinalIgnoreCase) ||
            SensitiveNames.Any(s => parts[^1].Contains(s, StringComparison.OrdinalIgnoreCase)))) throw new Failure("PATH");
        return char.ToUpperInvariant(value[0]) + value[1..];
    }

    private sealed class LineReader(Stream stream)
    {
        private readonly byte[] buffer = new byte[4096];
        private int position;
        private int available;
        public async Task<string?> ReadLineAsync(CancellationToken token)
        {
            using var line = new MemoryStream();
            while (true)
            {
                if (position == available)
                {
                    available = await stream.ReadAsync(buffer.AsMemory(), CancellationToken.None).AsTask().WaitAsync(token);
                    position = 0;
                    if (available == 0)
                    {
                        if (line.Length == 0) return null;
                        throw new Failure("PROTOCOL");
                    }
                }
                byte b = buffer[position++];
                if (b == 10) break;
                if (line.Length >= MaxLine) throw new Failure("PROTOCOL");
                line.WriteByte(b);
            }
            byte[] bytes = line.ToArray();
            int count = bytes.Length;
            if (count > 0 && bytes[count - 1] == 13) count--;
            try { return new UTF8Encoding(false, true).GetString(bytes, 0, count); }
            catch (DecoderFallbackException) { throw new Failure("PROTOCOL"); }
        }
    }

    private sealed class LockedFile : IDisposable
    {
        public string Path { get; private init; } = "";
        public List<Parent> Parents { get; } = [];
        public Identity FileIdentity { get; private set; } = new("", "");
        public byte[] Before { get; private set; } = [];
        public string BeforeHash { get; private set; } = "";
        private SafeFileHandle? file;

        public static LockedFile Open(Prepare prepare)
        {
            var result = new LockedFile { Path = prepare.Path };
            try
            {
                string root = prepare.Path[..3];
                string volume = Volume(root, true);
                foreach (string denied in prepare.DenyRoots)
                {
                    string deniedVolume = Volume(denied[..3], false);
                    if (string.Equals(volume, deniedVolume, StringComparison.OrdinalIgnoreCase) && Within(prepare.Path[2..], denied[2..]))
                        throw new Failure("PATH");
                }
                string[] parts = prepare.Path[3..].Split('\\');
                string current = root;
                result.AddParent(current);
                for (int i = 0; i < parts.Length - 1; i++)
                {
                    current = current.EndsWith('\\') ? current + parts[i] : current + "\\" + parts[i];
                    result.AddParent(current);
                }
                result.file = OpenHandle(prepare.Path, Native.GENERIC_READ | Native.GENERIC_WRITE, 0, Native.FILE_FLAG_OPEN_REPARSE_POINT);
                result.FileIdentity = Inspect(result.file, prepare.Path, false);
                result.Before = Read(result.file);
                result.BeforeHash = Hash(result.Before);
                result.Revalidate();
                return result;
            }
            catch { result.Dispose(); throw; }
        }

        private static bool Within(string path, string root)
        {
            string normalized = root.TrimEnd('\\');
            return path.Equals(normalized, StringComparison.OrdinalIgnoreCase) || path.StartsWith(normalized + "\\", StringComparison.OrdinalIgnoreCase);
        }

        private void AddParent(string path)
        {
            SafeFileHandle handle = OpenHandle(path, Native.FILE_READ_ATTRIBUTES, Native.FILE_SHARE_READ,
                Native.FILE_FLAG_BACKUP_SEMANTICS | Native.FILE_FLAG_OPEN_REPARSE_POINT);
            try { Parents.Add(new Parent(path, handle, Inspect(handle, path, true))); }
            catch { handle.Dispose(); throw; }
        }

        public void Revalidate()
        {
            foreach (var parent in Parents)
                if (Inspect(parent.Handle, parent.Path, true) != parent.Identity) throw new Failure("IDENTITY");
            if (file is null || Inspect(file, Path, false) != FileIdentity) throw new Failure("IDENTITY");
            byte[] now = Read(file);
            if (!string.Equals(Hash(now), BeforeHash, StringComparison.Ordinal)) throw new Failure("HASH");
        }

        public void WriteAndVerify(byte[] bytes)
        {
            if (file is null) throw new Failure("IO");
            Seek(file, 0);
            int offset = 0;
            while (offset < bytes.Length)
            {
                int count = Math.Min(65536, bytes.Length - offset);
                byte[] chunk = bytes.AsSpan(offset, count).ToArray();
                if (!Native.WriteFile(file, chunk, (uint)count, out uint written, IntPtr.Zero) || written == 0 || written > count) throw new Failure("IO");
                offset += (int)written;
#if WRITEBACK_TESTING
                if (pauseAt == "--test-pause-after-first-chunk") Pause("after-first-chunk");
#endif
            }
            if (!Native.SetEndOfFile(file) || !Native.FlushFileBuffers(file)) throw new Failure("IO");
#if WRITEBACK_TESTING
            if (pauseAt == "--test-pause-after-flush") Pause("after-flush");
#endif
            byte[] actual = Read(file);
            if (actual.Length != bytes.Length || Hash(actual) != Hash(bytes)) throw new Failure("READBACK");
        }

#if WRITEBACK_TESTING
        private static void Pause(string phase)
        {
            Send(new { v = 1, type = "test-pause", operationId, nonce, phase });
            new ManualResetEventSlim(false).Wait();
        }
#endif

        public void Dispose()
        {
            file?.Dispose();
            for (int i = Parents.Count - 1; i >= 0; i--) Parents[i].Handle.Dispose();
        }
    }

    private static string Volume(string root, bool target)
    {
        if (Native.GetDriveType(root) != 3) throw new Failure("VOLUME");
        var device = new StringBuilder(1024);
        if (Native.QueryDosDevice(root[..2], device, device.Capacity) == 0 || device.ToString().StartsWith(@"\??\", StringComparison.OrdinalIgnoreCase))
            throw new Failure("VOLUME");
        var volume = new StringBuilder(1024);
        if (!Native.GetVolumeNameForVolumeMountPoint(root, volume, volume.Capacity)) throw new Failure("VOLUME");
        if (target)
        {
            var fs = new StringBuilder(64);
            if (!Native.GetVolumeInformation(root, null, 0, out _, out _, out _, fs, fs.Capacity) ||
                !fs.ToString().Equals("NTFS", StringComparison.OrdinalIgnoreCase)) throw new Failure("VOLUME");
        }
        return volume.ToString();
    }

    private static SafeFileHandle OpenHandle(string path, uint access, uint sharing, uint flags)
    {
        SafeFileHandle handle = Native.CreateFile(path, access, sharing, IntPtr.Zero, 3, flags, IntPtr.Zero);
        if (handle.IsInvalid) { handle.Dispose(); throw new Failure("ACCESS"); }
        return handle;
    }

    private static Identity Inspect(SafeFileHandle handle, string expectedPath, bool directory)
    {
        if (Native.GetFileType(handle) != 1 || !Native.GetFileInformationByHandle(handle, out var info)) throw new Failure("IDENTITY");
        const uint unsupported = 0x00000040 | 0x00000200 | 0x00000400 | 0x00000800 | 0x00001000 | 0x00004000 | 0x00040000 | 0x00400000;
        if ((info.FileAttributes & unsupported) != 0 || ((info.FileAttributes & 0x10) != 0) != directory || (!directory && info.NumberOfLinks != 1))
            throw new Failure("ATTRIBUTES");
        var final = new StringBuilder(32768);
        uint count = Native.GetFinalPathNameByHandle(handle, final, (uint)final.Capacity, 0);
        if (count == 0 || count >= final.Capacity) throw new Failure("IDENTITY");
        string actual = final.ToString();
        if (!actual.StartsWith(@"\\?\", StringComparison.Ordinal) ||
            !actual[4..].Equals(expectedPath, StringComparison.OrdinalIgnoreCase)) throw new Failure("IDENTITY");
        if (!Native.GetFileInformationByHandleEx(handle, 18, out var id, (uint)Marshal.SizeOf<Native.FileIdInfo>())) throw new Failure("IDENTITY");
        byte[] fileId = new byte[16];
        BitConverter.GetBytes(id.FileIdLow).CopyTo(fileId, 0);
        BitConverter.GetBytes(id.FileIdHigh).CopyTo(fileId, 8);
        return new Identity(id.VolumeSerialNumber.ToString("x16", CultureInfo.InvariantCulture), Convert.ToHexStringLower(fileId));
    }

    private static byte[] Read(SafeFileHandle handle)
    {
        if (!Native.GetFileSizeEx(handle, out long size) || size < 0 || size > MaxBytes) throw new Failure("SIZE");
        Seek(handle, 0);
        var bytes = new byte[(int)size];
        int offset = 0;
        while (offset < bytes.Length)
        {
            var chunk = new byte[Math.Min(65536, bytes.Length - offset)];
            if (!Native.ReadFile(handle, chunk, (uint)chunk.Length, out uint count, IntPtr.Zero) || count == 0 || count > chunk.Length) throw new Failure("IO");
            Array.Copy(chunk, 0, bytes, offset, (int)count);
            offset += (int)count;
        }
        if (!Native.GetFileSizeEx(handle, out long after) || after != size) throw new Failure("SIZE");
        return bytes;
    }

    private static void Seek(SafeFileHandle handle, long offset)
    {
        if (!Native.SetFilePointerEx(handle, offset, out _, 0)) throw new Failure("IO");
    }

    private static class Native
    {
        internal const uint GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000, FILE_READ_ATTRIBUTES = 0x80,
            FILE_SHARE_READ = 1, FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000, FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
        [StructLayout(LayoutKind.Sequential)] internal struct FileIdInfo { public ulong VolumeSerialNumber, FileIdLow, FileIdHigh; }
        [StructLayout(LayoutKind.Sequential)] internal struct FileInformation
        {
            public uint FileAttributes, CreationTimeLow, CreationTimeHigh, LastAccessTimeLow, LastAccessTimeHigh, LastWriteTimeLow, LastWriteTimeHigh,
                VolumeSerialNumber, FileSizeHigh, FileSizeLow, NumberOfLinks, FileIndexHigh, FileIndexLow;
        }
        [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)]
        internal static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation info);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int infoClass, out FileIdInfo info, uint size);
        [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, SetLastError = true)]
        internal static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint length, uint flags);
        [DllImport("kernel32.dll", EntryPoint = "GetDriveTypeW", CharSet = CharSet.Unicode)] internal static extern uint GetDriveType(string root);
        [DllImport("kernel32.dll", EntryPoint = "QueryDosDeviceW", CharSet = CharSet.Unicode, SetLastError = true)] internal static extern uint QueryDosDevice(string name, StringBuilder target, int max);
        [DllImport("kernel32.dll", EntryPoint = "GetVolumeNameForVolumeMountPointW", CharSet = CharSet.Unicode, SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetVolumeNameForVolumeMountPoint(string root, StringBuilder volume, int length);
        [DllImport("kernel32.dll", EntryPoint = "GetVolumeInformationW", CharSet = CharSet.Unicode, SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetVolumeInformation(string root, StringBuilder? volume, int volumeSize, out uint serial, out uint maxComponent, out uint flags, StringBuilder fileSystem, int fsSize);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern uint GetFileType(SafeFileHandle handle);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool GetFileSizeEx(SafeFileHandle handle, out long size);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool SetFilePointerEx(SafeFileHandle handle, long distance, out long position, uint method);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool ReadFile(SafeFileHandle handle, byte[] bytes, uint count, out uint read, IntPtr overlapped);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool WriteFile(SafeFileHandle handle, byte[] bytes, uint count, out uint written, IntPtr overlapped);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool SetEndOfFile(SafeFileHandle handle);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool FlushFileBuffers(SafeFileHandle handle);
    }
}
