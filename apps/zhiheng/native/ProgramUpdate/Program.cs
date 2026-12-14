using Microsoft.Win32.SafeHandles;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

// The only operation this process can perform is the signed installer handoff.
internal static class Program
{
    private const int MaxInputLineBytes = 256 * 1024;
    private const int MaxManifestBytes = 32768;
    private const int MaxPayloadBytes = 16000;
    private const long MaxSafeInteger = 9007199254740991;
    private const long MaxInstallerBytes = 1073741824;
    private static readonly byte[] SignatureContext = Encoding.UTF8.GetBytes("DULI_PROGRAM_RELEASE_V1\0");
    private static readonly Regex DeviceName = new(@"^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|COM[1-9¹²³]|LPT[1-9¹²³])$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex UtcTimestamp = new(@"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,7})?Z$", RegexOptions.CultureInvariant);

    private static async Task<int> Main(string[] args)
    {
        Stage? stage = null;
        Process? parent = null;
        bool startAttempted = false;
        try
        {
            if (args.Length != 0) throw new Failure("ARGUMENT");
            var input = new LineReader(Console.OpenStandardInput());
            using var preparation = new CancellationTokenSource(TimeSpan.FromSeconds(30));
            Request request;
            try
            {
                string? first = await input.ReadLineAsync(preparation.Token);
                if (first is null) throw new Failure("PROTOCOL");
                request = ParseRequest(first);
                stage = await OpenStageAsync(request, preparation.Token);
                parent = OpenParent(request);
                Release release = await VerifyReleaseAsync(stage, request.CurrentVersion, preparation.Token);
                using var descendants = new DescendantTracker(parent, request.ParentStartTicks);
                descendants.Capture(null, preparation.Token.ThrowIfCancellationRequested);
                preparation.Token.ThrowIfCancellationRequested();
                if (parent.HasExited) throw new Failure("PARENT_EXITED");
                Send(new { state = "READY", nonce = request.Nonce });

                using var commitTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
                string? commit;
                try { commit = await input.ReadLineAsync(commitTimeout.Token); }
                catch (OperationCanceledException) { throw new Failure("COMMIT_TIMEOUT"); }
                if (commit is null) throw new Failure("CANCELLED");
                if (commit != "COMMIT") throw new Failure("CANCELLED");

                try { await parent.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(20)); }
                catch (TimeoutException) { throw new Failure("PARENT_TIMEOUT"); }
                if (parent.ExitCode != 0) throw new Failure("PARENT_EXIT_CODE");
                var childrenDeadline = Stopwatch.StartNew();
                void CheckChildrenDeadline()
                {
                    if (childrenDeadline.Elapsed >= TimeSpan.FromSeconds(20)) throw new Failure("CHILDREN_NOT_EXITED");
                }
                long parentExitTicks = descendants.ParentExitTicks();
                descendants.Capture(parentExitTicks, CheckChildrenDeadline);
                descendants.WaitForExit(childrenDeadline);
                descendants.Dispose();

                // The original locked file is checked again after the handoff delay.
                using var finalCheck = new CancellationTokenSource(TimeSpan.FromSeconds(30));
                try
                {
                    stage.Revalidate();
                    await stage.VerifyInstallerAsync(release.Bytes, release.Sha256, finalCheck.Token);
                    stage.Revalidate();
                }
                catch (OperationCanceledException) { throw new Failure("VERIFY_TIMEOUT"); }

                var start = new ProcessStartInfo
                {
                    FileName = stage.InstallerPath,
                    WorkingDirectory = stage.Path,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                };
                start.ArgumentList.Add("/S");
                start.ArgumentList.Add("/currentuser");
                startAttempted = true;
                Process? installer;
                try { installer = Process.Start(start); }
                catch { throw new Failure("INSTALLER_START_FAILED"); }
                if (installer is null) throw new Failure("INSTALLER_START_FAILED");
                using (installer)
                {
                    stage.TryWriteResult("installer-started", null, "INSTALLER_STARTED");
                    installer.StandardInput.Close();
                    _ = DiscardAsync(installer.StandardOutput.BaseStream);
                    _ = DiscardAsync(installer.StandardError.BaseStream);
                    try { await installer.WaitForExitAsync().WaitAsync(TimeSpan.FromMinutes(10)); }
                    catch (TimeoutException) { throw new Failure("INSTALLER_TIMEOUT"); }
                    int exitCode = installer.ExitCode;
                    stage.TryWriteResult("installer-finished", exitCode,
                        exitCode == 0 ? "INSTALLER_EXITED" : "INSTALLER_EXIT_NONZERO");
                    if (exitCode != 0) { SendFailure("INSTALLER_EXIT_NONZERO"); return 1; }
                    return 0;
                }
            }
            catch (OperationCanceledException) when (preparation.IsCancellationRequested)
            {
                throw new Failure("PREPARE_TIMEOUT");
            }
        }
        catch (Failure failure)
        {
            stage?.TryWriteResult(startAttempted ? "unknown" : "failed", null, failure.Code);
            SendFailure(failure.Code);
            return 1;
        }
        catch
        {
            stage?.TryWriteResult(startAttempted ? "unknown" : "failed", null, "IO");
            SendFailure("IO");
            return 1;
        }
        finally
        {
            stage?.Dispose();
            parent?.Dispose();
        }
    }

    private static async Task DiscardAsync(Stream stream)
    {
        try { await stream.CopyToAsync(Stream.Null); }
        catch { /* Output is deliberately discarded; it is never protocol data. */ }
    }

    private static void Send(object value)
    {
        Console.Out.WriteLine(JsonSerializer.Serialize(value));
        Console.Out.Flush();
    }

    private static void SendFailure(string code)
    {
        try { Send(new { state = "FAILED", code }); }
        catch { /* The parent may have already closed its end of stdout. */ }
    }

    private sealed class Failure(string code) : Exception { public string Code { get; } = code; }
    private sealed record Request(string Nonce, int ParentPid, long ParentStartTicks, string CurrentVersion, string StageDirectory);
    private sealed record Release(long Bytes, string Sha256);

    private static Request ParseRequest(string line)
    {
        using JsonDocument json = ParseObject(Encoding.UTF8.GetBytes(line), "PROTOCOL");
        JsonElement root = json.RootElement;
        Fields(root, "PROTOCOL", "nonce", "parentPid", "parentStartTicks", "currentVersion", "stageDirectory");
        string nonce = String(root, "nonce", 64, "PROTOCOL");
        if (!IsHex(nonce, 64)) throw new Failure("PROTOCOL");
        long pid = Integer(root, "parentPid", int.MaxValue, "PROTOCOL");
        string ticksText = String(root, "parentStartTicks", 19, "PROTOCOL");
        if (ticksText.Length == 0 || !ticksText.All(char.IsAsciiDigit) ||
            !long.TryParse(ticksText, NumberStyles.None, CultureInfo.InvariantCulture, out long ticks) || ticks <= 0)
            throw new Failure("PROTOCOL");
        string version = String(root, "currentVersion", MaxInputLineBytes, "PROTOCOL");
        if (!IsVersion(version)) throw new Failure("PROTOCOL");
        string path = ValidatePath(String(root, "stageDirectory", 32700, "PROTOCOL"));
        return new Request(nonce, (int)pid, ticks, version, path);
    }

    private static Process OpenParent(Request request)
    {
        if (request.ParentPid == Environment.ProcessId) throw new Failure("PARENT");
        Process? process = null;
        try
        {
            if (Native.NtQueryInformationProcess(Native.GetCurrentProcess(), 0, out var basic,
                    Marshal.SizeOf<Native.ProcessBasicInformation>(), out _) != 0 ||
                basic.UniqueProcessId.ToUInt64() != (ulong)Environment.ProcessId ||
                basic.InheritedFromUniqueProcessId.ToUInt64() != (ulong)request.ParentPid)
                throw new Failure("PARENT");
            process = Process.GetProcessById(request.ParentPid);
            SafeProcessHandle handle = process.SafeHandle; // Retain this process, not merely its reusable PID.
            if (process.HasExited || process.StartTime.ToUniversalTime().Ticks != request.ParentStartTicks)
                throw new Failure("PARENT");
            var image = new StringBuilder(32768);
            uint length = (uint)image.Capacity;
            if (!Native.QueryFullProcessImageName(handle, 0, image, ref length)) throw new Failure("PARENT");
            FileVersionInfo version = FileVersionInfo.GetVersionInfo(image.ToString());
            if (!string.Equals(version.ProductName, "独砺", StringComparison.Ordinal) ||
                !MatchesProductVersion(version.ProductVersion, request.CurrentVersion)) throw new Failure("PARENT");
            return process;
        }
        catch (Failure) { process?.Dispose(); throw; }
        catch { process?.Dispose(); throw new Failure("PARENT"); }
    }

    private static bool MatchesProductVersion(string? actual, string expected)
    {
        if (actual is null) return false;
        if (IsVersion(actual)) return string.Equals(actual, expected, StringComparison.Ordinal);
        if (!actual.EndsWith(".0", StringComparison.Ordinal)) return false;
        string trimmed = actual[..^2];
        return IsVersion(trimmed) && string.Equals(trimmed, expected, StringComparison.Ordinal);
    }

    private static async Task<Stage> OpenStageAsync(Request request, CancellationToken token)
    {
        Task<Stage> opening = Task.Run(() => Stage.Open(request.StageDirectory, request.Nonce));
        try { return await opening.WaitAsync(token); }
        catch
        {
            // A slow native open can complete after the deadline; do not leak its handles.
            _ = opening.ContinueWith(t =>
            {
                if (t.Status == TaskStatus.RanToCompletion) t.Result.Dispose();
                else _ = t.Exception;
            }, TaskScheduler.Default);
            throw;
        }
    }

    private static async Task<Release> VerifyReleaseAsync(Stage stage, string currentVersion, CancellationToken token)
    {
        byte[] manifest = await stage.ReadManifestAsync(token);
        using JsonDocument manifestJson = ParseObject(manifest, "MANIFEST");
        JsonElement root = manifestJson.RootElement;
        Fields(root, "MANIFEST", "schemaVersion", "keyId", "payloadBase64", "signatureBase64");
        if (Integer(root, "schemaVersion", 1, "MANIFEST") != 1) throw new Failure("MANIFEST");
        string keyId = String(root, "keyId", 64, "MANIFEST");
        if (!IsHex(keyId, 64) || !IsHex(UpdateTrust.KeyId, 64) ||
            !keyId.Equals(UpdateTrust.KeyId, StringComparison.OrdinalIgnoreCase)) throw new Failure("KEY");
        byte[] payload = DecodeBase64Url(String(root, "payloadBase64", 22000, "MANIFEST"), MaxPayloadBytes, "MANIFEST");
        string signatureText = String(root, "signatureBase64", 86, "MANIFEST");
        if (signatureText.Length != 86) throw new Failure("MANIFEST");
        byte[] signature = DecodeBase64Url(signatureText, 64, "MANIFEST");
        if (signature.Length != 64) throw new Failure("MANIFEST");
        VerifySignature(payload, signature);

        using JsonDocument payloadJson = ParseObject(payload, "PAYLOAD");
        JsonElement data = payloadJson.RootElement;
        Fields(data, "PAYLOAD", "appId", "channel", "platform", "arch", "version", "releaseSequence", "issuedAt",
            "minimumSourceVersion", "maximumSourceVersion", "notes", "artifact");
        if (String(data, "appId", 64, "PAYLOAD") != "cn.zhiheng.cpa" ||
            String(data, "channel", 64, "PAYLOAD") != "internal-preview" ||
            String(data, "platform", 16, "PAYLOAD") != "win32" ||
            String(data, "arch", 16, "PAYLOAD") != "x64") throw new Failure("PAYLOAD");
        string target = String(data, "version", MaxPayloadBytes, "PAYLOAD");
        string minimum = String(data, "minimumSourceVersion", MaxPayloadBytes, "PAYLOAD");
        string maximum = String(data, "maximumSourceVersion", MaxPayloadBytes, "PAYLOAD");
        if (!IsVersion(target) || !IsVersion(minimum) || !IsVersion(maximum)) throw new Failure("PAYLOAD");
        if (CompareVersion(target, currentVersion) <= 0 || CompareVersion(minimum, maximum) > 0 ||
            CompareVersion(currentVersion, minimum) < 0 || CompareVersion(currentVersion, maximum) > 0)
            throw new Failure("VERSION");
        _ = Integer(data, "releaseSequence", MaxSafeInteger, "PAYLOAD");
        string issued = String(data, "issuedAt", 28, "PAYLOAD");
        if (!UtcTimestamp.IsMatch(issued) || !DateTime.TryParseExact(issued,
            ["yyyy-MM-dd'T'HH:mm:ss'Z'", "yyyy-MM-dd'T'HH:mm:ss.FFFFFFF'Z'"], CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out _)) throw new Failure("PAYLOAD");
        string notes = String(data, "notes", 8000, "PAYLOAD");
        if (notes.Length == 0) throw new Failure("PAYLOAD");
        JsonElement artifact = data.GetProperty("artifact");
        Fields(artifact, "PAYLOAD", "kind", "bytes", "sha256");
        if (String(artifact, "kind", 16, "PAYLOAD") != "nsis") throw new Failure("PAYLOAD");
        long bytes = Integer(artifact, "bytes", MaxInstallerBytes, "PAYLOAD");
        string hash = String(artifact, "sha256", 64, "PAYLOAD");
        if (!IsHex(hash, 64)) throw new Failure("PAYLOAD");
        await stage.VerifyInstallerAsync(bytes, hash, token);
        stage.Revalidate();
        return new Release(bytes, hash);
    }

    private static void VerifySignature(byte[] payload, byte[] signature)
    {
        try
        {
            byte[] key = Convert.FromBase64String(UpdateTrust.PublicKeySpki);
            if (Convert.ToBase64String(key) != UpdateTrust.PublicKeySpki) throw new Failure("TRUST");
            using ECDsa verifier = ECDsa.Create();
            verifier.ImportSubjectPublicKeyInfo(key, out int consumed);
            if (consumed != key.Length || verifier.KeySize != 256 ||
                verifier.ExportParameters(false).Curve.Oid.Value != "1.2.840.10045.3.1.7") throw new Failure("TRUST");
            byte[] message = new byte[SignatureContext.Length + payload.Length];
            SignatureContext.CopyTo(message, 0);
            payload.CopyTo(message, SignatureContext.Length);
            if (!verifier.VerifyData(message, signature, HashAlgorithmName.SHA256,
                DSASignatureFormat.IeeeP1363FixedFieldConcatenation)) throw new Failure("SIGNATURE");
        }
        catch (Failure) { throw; }
        catch { throw new Failure("TRUST"); }
    }

    private static JsonDocument ParseObject(ReadOnlyMemory<byte> bytes, string code)
    {
        try
        {
            JsonDocument json = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = 8, AllowTrailingCommas = false, CommentHandling = JsonCommentHandling.Disallow });
            if (json.RootElement.ValueKind == JsonValueKind.Object) return json;
            json.Dispose();
            throw new Failure(code);
        }
        catch (JsonException) { throw new Failure(code); }
    }

    private static void Fields(JsonElement item, string code, params string[] fields)
    {
        if (item.ValueKind != JsonValueKind.Object) throw new Failure(code);
        var remaining = new HashSet<string>(fields, StringComparer.Ordinal);
        foreach (JsonProperty property in item.EnumerateObject())
            if (!remaining.Remove(property.Name)) throw new Failure(code); // Includes duplicates.
        if (remaining.Count != 0) throw new Failure(code);
    }

    private static string String(JsonElement item, string name, int max, string code)
    {
        if (!item.TryGetProperty(name, out JsonElement property) || property.ValueKind != JsonValueKind.String) throw new Failure(code);
        string? value = property.GetString();
        if (value is null || value.Length > max) throw new Failure(code);
        return value;
    }

    private static long Integer(JsonElement item, string name, long max, string code)
    {
        if (!item.TryGetProperty(name, out JsonElement property) || property.ValueKind != JsonValueKind.Number ||
            !property.TryGetInt64(out long value) || value <= 0 || value > max) throw new Failure(code);
        return value;
    }

    private static byte[] DecodeBase64Url(string value, int maxBytes, string code)
    {
        if (value.Length == 0 || value.Length % 4 == 1 || value.Any(c =>
            !(char.IsAsciiLetterOrDigit(c) || c is '-' or '_'))) throw new Failure(code);
        try
        {
            string standard = value.Replace('-', '+').Replace('_', '/');
            standard += new string('=', (4 - standard.Length % 4) % 4);
            byte[] bytes = Convert.FromBase64String(standard);
            string canonical = Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
            if (bytes.Length > maxBytes || canonical != value) throw new Failure(code);
            return bytes;
        }
        catch (FormatException) { throw new Failure(code); }
    }

    private static bool IsHex(string value, int length) => value.Length == length && value.All(c =>
        c is >= '0' and <= '9' or >= 'a' and <= 'f' or >= 'A' and <= 'F');

    private static bool IsVersion(string value)
    {
        string[] parts = value.Split('.');
        return parts.Length == 3 && parts.All(p => p.Length > 0 && (p.Length == 1 || p[0] != '0') && p.All(char.IsAsciiDigit));
    }

    private static int CompareVersion(string left, string right)
    {
        string[] a = left.Split('.');
        string[] b = right.Split('.');
        for (int i = 0; i < 3; i++)
        {
            int comparison = a[i].Length.CompareTo(b[i].Length);
            if (comparison == 0) comparison = string.CompareOrdinal(a[i], b[i]);
            if (comparison != 0) return comparison;
        }
        return 0;
    }

    private static string ValidatePath(string value)
    {
        if (value.Length < 3 || !char.IsAsciiLetter(value[0]) || value[1] != ':' || value[2] != '\\' || value.Contains('/')) throw new Failure("PATH");
        if (value.Length == 3) return char.ToUpperInvariant(value[0]) + @":\";
        string[] parts = value[3..].Split('\\');
        foreach (string part in parts)
        {
            if (part.Length == 0 || part is "." or ".." || part.EndsWith(' ') || part.EndsWith('.') ||
                part.Any(c => c < 32 || c is '<' or '>' or ':' or '"' or '|' or '?' or '*')) throw new Failure("PATH");
            if (DeviceName.IsMatch(part.Split('.')[0].TrimEnd(' ', '.'))) throw new Failure("PATH");
        }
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
                if (line.Length >= MaxInputLineBytes) throw new Failure("PROTOCOL");
                line.WriteByte(b);
            }
            byte[] bytes = line.ToArray();
            int length = bytes.Length;
            if (length > 0 && bytes[length - 1] == 13) length--;
            try { return new UTF8Encoding(false, true).GetString(bytes, 0, length); }
            catch (DecoderFallbackException) { throw new Failure("PROTOCOL"); }
        }
    }

    private sealed class DescendantTracker : IDisposable
    {
        private sealed record Scope(uint Pid, long CreationTicks, SafeProcessHandle Handle);
        private sealed record Snapshot(Dictionary<uint, List<uint>> Children, HashSet<uint> Present);
        private readonly Scope root;
        private readonly Dictionary<(uint Pid, long CreationTicks), Scope> captured = [];
        private readonly uint helperPid = (uint)Environment.ProcessId;

        public DescendantTracker(Process parent, long parentStartTicks)
        {
            root = new Scope((uint)parent.Id, parentStartTicks, parent.SafeHandle);
        }

        public long ParentExitTicks()
        {
            var (created, exited) = ProcessTimes(root.Handle);
            if (created != root.CreationTicks || exited == 0) throw new Failure("CHILDREN_NOT_EXITED");
            return exited;
        }

        public void Capture(long? parentExitTicks, Action checkDeadline)
        {
            try
            {
                Snapshot snapshot = TakeSnapshot(checkDeadline);
                var queue = new Queue<Scope>();
                queue.Enqueue(root);
                foreach (Scope item in captured.Values) queue.Enqueue(item);
                var visited = new HashSet<(uint, long)>();
                while (queue.Count > 0)
                {
                    checkDeadline();
                    Scope scope = queue.Dequeue();
                    if (!visited.Add((scope.Pid, scope.CreationTicks))) continue;
                    var (created, exited) = ProcessTimes(scope.Handle);
                    if (created != scope.CreationTicks || (exited != 0 && exited < created))
                        throw new Failure("CHILDREN_NOT_EXITED");
                    if (!snapshot.Children.TryGetValue(scope.Pid, out List<uint>? children)) continue;
                    foreach (uint pid in children)
                    {
                        checkDeadline();
                        // Skipping the helper branch also excludes its descendants.
                        if (pid == helperPid || pid == root.Pid) continue;
                        Scope? child = TryOpen(pid, checkDeadline);
                        if (child is null) continue;
                        if (child.CreationTicks < root.CreationTicks || child.CreationTicks < scope.CreationTicks ||
                            (exited != 0 && child.CreationTicks > exited) ||
                            (parentExitTicks is long limit && child.CreationTicks > limit))
                        {
                            child.Handle.Dispose();
                            continue;
                        }
                        var key = (child.Pid, child.CreationTicks);
                        if (captured.TryGetValue(key, out Scope? existing))
                        {
                            child.Handle.Dispose();
                            queue.Enqueue(existing);
                        }
                        else
                        {
                            captured.Add(key, child);
                            queue.Enqueue(child);
                        }
                    }
                }
                checkDeadline();
            }
            catch (OperationCanceledException) { throw; }
            catch (Failure) { throw; }
            catch { throw new Failure("CHILDREN_NOT_EXITED"); }
        }

        public void WaitForExit(Stopwatch deadline)
        {
            foreach (Scope process in captured.Values)
            {
                double remaining = (TimeSpan.FromSeconds(20) - deadline.Elapsed).TotalMilliseconds;
                if (remaining <= 0) throw new Failure("CHILDREN_NOT_EXITED");
                uint wait = (uint)Math.Ceiling(remaining);
                if (Native.WaitForSingleObject(process.Handle, wait) != 0) throw new Failure("CHILDREN_NOT_EXITED");
            }
        }

        private static Scope? TryOpen(uint pid, Action checkDeadline)
        {
            SafeProcessHandle? handle = Native.OpenProcess(Native.SYNCHRONIZE | Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (handle.IsInvalid)
            {
                int error = Marshal.GetLastWin32Error();
                handle.Dispose();
                if (error == 87) return null; // The process no longer exists.
                checkDeadline();
                if (!TakeSnapshot(checkDeadline).Present.Contains(pid)) return null;
                throw new Failure("CHILDREN_NOT_EXITED");
            }
            try
            {
                long created;
                try { (created, _) = ProcessTimes(handle); }
                catch (Failure)
                {
                    if (Native.WaitForSingleObject(handle, 0) == 0) return null;
                    throw;
                }
                var result = new Scope(pid, created, handle);
                handle = null;
                return result;
            }
            finally { handle?.Dispose(); }
        }

        private static (long Created, long Exited) ProcessTimes(SafeProcessHandle handle)
        {
            if (!Native.GetProcessTimes(handle, out var created, out var exited, out _, out _))
                throw new Failure("CHILDREN_NOT_EXITED");
            try
            {
                long createdValue = created.Value;
                long exitedValue = exited.Value;
                if (createdValue <= 0) throw new Failure("CHILDREN_NOT_EXITED");
                return (DateTime.FromFileTimeUtc(createdValue).Ticks,
                    exitedValue == 0 ? 0 : DateTime.FromFileTimeUtc(exitedValue).Ticks);
            }
            catch (Failure) { throw; }
            catch { throw new Failure("CHILDREN_NOT_EXITED"); }
        }

        private static Snapshot TakeSnapshot(Action checkDeadline)
        {
            using SafeFileHandle snapshot = Native.CreateToolhelp32Snapshot(0x00000002, 0);
            if (snapshot.IsInvalid) throw new Failure("CHILDREN_NOT_EXITED");
            var entry = new Native.ProcessEntry { Size = (uint)Marshal.SizeOf<Native.ProcessEntry>() };
            if (!Native.Process32First(snapshot, ref entry)) throw new Failure("CHILDREN_NOT_EXITED");
            var children = new Dictionary<uint, List<uint>>();
            var present = new HashSet<uint>();
            while (true)
            {
                checkDeadline();
                present.Add(entry.ProcessId);
                if (!children.TryGetValue(entry.ParentProcessId, out List<uint>? list))
                {
                    list = [];
                    children.Add(entry.ParentProcessId, list);
                }
                list.Add(entry.ProcessId);
                if (!Native.Process32Next(snapshot, ref entry))
                {
                    if (Marshal.GetLastWin32Error() != 18) throw new Failure("CHILDREN_NOT_EXITED");
                    break;
                }
            }
            return new Snapshot(children, present);
        }

        public void Dispose()
        {
            foreach (Scope item in captured.Values) item.Handle.Dispose();
            captured.Clear();
        }
    }

    private sealed class Stage : IDisposable
    {
        private readonly string nonce;
        private readonly List<(string Path, SafeFileHandle Handle, FileIdentity Identity)> parents = [];
        private FileStream? manifest;
        private FileStream? installer;
        private FileIdentity manifestIdentity;
        private FileIdentity installerIdentity;
        private bool parentsReady;
        public string Path { get; }
        public string InstallerPath => System.IO.Path.Combine(Path, "installer.exe");
        private string ManifestPath => System.IO.Path.Combine(Path, "manifest.json");

        private Stage(string path, string nonce) { Path = path; this.nonce = nonce; }

        public static Stage Open(string path, string nonce)
        {
            var stage = new Stage(path, nonce);
            try
            {
                string root = path[..3];
                var device = new StringBuilder(1024);
                var fileSystem = new StringBuilder(64);
                if (Native.GetDriveType(root) != 3 || Native.QueryDosDevice(root[..2], device, device.Capacity) == 0 ||
                    device.ToString().StartsWith(@"\??\", StringComparison.OrdinalIgnoreCase) ||
                    !Native.GetVolumeInformation(root, null, 0, out _, out _, out _, fileSystem, fileSystem.Capacity) ||
                    !fileSystem.ToString().Equals("NTFS", StringComparison.OrdinalIgnoreCase)) throw new Failure("VOLUME");
                stage.AddParent(root);
                string current = root;
                if (path.Length > 3)
                {
                    foreach (string part in path[3..].Split('\\'))
                    {
                        current = current.EndsWith('\\') ? current + part : current + "\\" + part;
                        stage.AddParent(current);
                    }
                }
                stage.parentsReady = true;
                stage.manifest = OpenFile(stage.ManifestPath, out stage.manifestIdentity);
                stage.installer = OpenFile(stage.InstallerPath, out stage.installerIdentity);
                stage.Revalidate();
                return stage;
            }
            catch (Failure failure)
            {
                stage.TryWriteResult("failed", null, failure.Code);
                stage.Dispose();
                throw;
            }
            catch
            {
                stage.TryWriteResult("failed", null, "IO");
                stage.Dispose();
                throw;
            }
        }

        private void AddParent(string path)
        {
            SafeFileHandle handle = OpenHandle(path, Native.FILE_READ_ATTRIBUTES, Native.FILE_SHARE_READ,
                Native.FILE_FLAG_OPEN_REPARSE_POINT | Native.FILE_FLAG_BACKUP_SEMANTICS);
            try { parents.Add((path, handle, Inspect(handle, path, true))); }
            catch { handle.Dispose(); throw; }
        }

        private static FileStream OpenFile(string path, out FileIdentity identity)
        {
            SafeFileHandle handle = OpenHandle(path, Native.GENERIC_READ, Native.FILE_SHARE_READ, Native.FILE_FLAG_OPEN_REPARSE_POINT);
            try
            {
                identity = Inspect(handle, path, false);
                return new FileStream(handle, FileAccess.Read, 65536, false);
            }
            catch { handle.Dispose(); throw; }
        }

        public void Revalidate()
        {
            RevalidateParents();
            if (manifest is null || installer is null || Inspect(manifest.SafeFileHandle, ManifestPath, false) != manifestIdentity ||
                Inspect(installer.SafeFileHandle, InstallerPath, false) != installerIdentity) throw new Failure("IDENTITY");
        }

        private void RevalidateParents()
        {
            if (!parentsReady) throw new Failure("IDENTITY");
            foreach (var entry in parents)
                if (Inspect(entry.Handle, entry.Path, true) != entry.Identity) throw new Failure("IDENTITY");
        }

        public async Task<byte[]> ReadManifestAsync(CancellationToken token)
        {
            if (manifest is null || manifest.Length <= 0 || manifest.Length > MaxManifestBytes) throw new Failure("MANIFEST");
            int length = checked((int)manifest.Length);
            byte[] bytes = new byte[length];
            manifest.Position = 0;
            await manifest.ReadExactlyAsync(bytes, token);
            if (manifest.Length != length) throw new Failure("MANIFEST");
            return bytes;
        }

        public async Task VerifyInstallerAsync(long expectedBytes, string expectedHash, CancellationToken token)
        {
            if (installer is null || installer.Length != expectedBytes) throw new Failure("INSTALLER_BYTES");
            installer.Position = 0;
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            byte[] buffer = new byte[65536];
            long count = 0;
            while (true)
            {
                int read = await installer.ReadAsync(buffer.AsMemory(), token);
                if (read == 0) break;
                count += read;
                if (count > expectedBytes) throw new Failure("INSTALLER_BYTES");
                hash.AppendData(buffer, 0, read);
            }
            if (count != expectedBytes || installer.Length != expectedBytes ||
                !Convert.ToHexStringLower(hash.GetHashAndReset()).Equals(expectedHash, StringComparison.OrdinalIgnoreCase))
                throw new Failure("INSTALLER_BYTES");
        }

        public void ReleaseFiles()
        {
            manifest?.Dispose(); manifest = null;
            installer?.Dispose(); installer = null;
        }

        public void TryWriteResult(string state, int? exitCode, string code)
        {
            string temp = System.IO.Path.Combine(Path, "result.json.tmp-" + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(16)));
            try
            {
                // Never write state through a changed or redirected directory chain.
                RevalidateParents();
                using (var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough))
                {
                    JsonSerializer.Serialize(file, new { nonce, state, exitCode, atUtc = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture), code });
                    file.Flush(true);
                }
                File.Move(temp, System.IO.Path.Combine(Path, "result.json"), true);
            }
            catch { /* State is best effort and must never trigger a second launch. */ }
        }

        public void Dispose()
        {
            ReleaseFiles();
            for (int i = parents.Count - 1; i >= 0; i--) parents[i].Handle.Dispose();
            parents.Clear();
        }
    }

    private readonly record struct FileIdentity(uint Volume, uint High, uint Low);

    private static SafeFileHandle OpenHandle(string path, uint access, uint sharing, uint flags)
    {
        SafeFileHandle handle = Native.CreateFile(@"\\?\" + path, access, sharing, IntPtr.Zero, 3, flags, IntPtr.Zero);
        if (handle.IsInvalid) { handle.Dispose(); throw new Failure("ACCESS"); }
        return handle;
    }

    private static FileIdentity Inspect(SafeFileHandle handle, string path, bool directory)
    {
        if (Native.GetFileType(handle) != 1 || !Native.GetFileInformationByHandle(handle, out var info) ||
            (info.FileAttributes & 0x400) != 0 || ((info.FileAttributes & 0x10) != 0) != directory ||
            (!directory && info.NumberOfLinks != 1)) throw new Failure("ATTRIBUTES");
        var final = new StringBuilder(32768);
        uint count = Native.GetFinalPathNameByHandle(handle, final, (uint)final.Capacity, 0);
        string actual = final.ToString();
        if (count == 0 || count >= final.Capacity || !actual.StartsWith(@"\\?\", StringComparison.Ordinal) ||
            !actual[4..].Equals(path, StringComparison.OrdinalIgnoreCase)) throw new Failure("IDENTITY");
        return new FileIdentity(info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow);
    }

    private static class Native
    {
        internal const uint GENERIC_READ = 0x80000000, FILE_READ_ATTRIBUTES = 0x80, FILE_SHARE_READ = 1,
            FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000, FILE_FLAG_BACKUP_SEMANTICS = 0x02000000,
            SYNCHRONIZE = 0x00100000, PROCESS_QUERY_LIMITED_INFORMATION = 0x00001000;
        [StructLayout(LayoutKind.Sequential)]
        internal struct FileTime
        {
            public uint Low, High;
            public readonly long Value => unchecked((long)(((ulong)High << 32) | Low));
        }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        internal struct ProcessEntry
        {
            public uint Size, Usage, ProcessId;
            public UIntPtr DefaultHeapId;
            public uint ModuleId, Threads, ParentProcessId;
            public int PriorityBase;
            public uint Flags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string? ExeFile;
        }
        [StructLayout(LayoutKind.Sequential)]
        internal struct ProcessBasicInformation
        {
            public IntPtr Reserved1, PebBaseAddress, Reserved2A, Reserved2B;
            public UIntPtr UniqueProcessId, InheritedFromUniqueProcessId;
        }
        [StructLayout(LayoutKind.Sequential)]
        internal struct FileInformation
        {
            public uint FileAttributes, CreationTimeLow, CreationTimeHigh, LastAccessTimeLow, LastAccessTimeHigh,
                LastWriteTimeLow, LastWriteTimeHigh, VolumeSerialNumber, FileSizeHigh, FileSizeLow, NumberOfLinks, FileIndexHigh, FileIndexLow;
        }
        [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)]
        internal static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation info);
        [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, SetLastError = true)]
        internal static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint length, uint flags);
        [DllImport("kernel32.dll", EntryPoint = "GetDriveTypeW", CharSet = CharSet.Unicode)]
        internal static extern uint GetDriveType(string root);
        [DllImport("kernel32.dll", EntryPoint = "QueryDosDeviceW", CharSet = CharSet.Unicode, SetLastError = true)]
        internal static extern uint QueryDosDevice(string name, StringBuilder target, int max);
        [DllImport("kernel32.dll", EntryPoint = "GetVolumeInformationW", CharSet = CharSet.Unicode, SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetVolumeInformation(string root, StringBuilder? volume, int volumeSize, out uint serial, out uint maxComponent, out uint flags, StringBuilder fileSystem, int fsSize);
        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern uint GetFileType(SafeFileHandle handle);
        [DllImport("kernel32.dll")]
        internal static extern IntPtr GetCurrentProcess();
        [DllImport("ntdll.dll", ExactSpelling = true)]
        internal static extern int NtQueryInformationProcess(IntPtr process, int informationClass,
            out ProcessBasicInformation information, int informationLength, out int returnLength);
        [DllImport("kernel32.dll", EntryPoint = "QueryFullProcessImageNameW", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool QueryFullProcessImageName(SafeProcessHandle process, uint flags, StringBuilder name, ref uint size);
        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern SafeFileHandle CreateToolhelp32Snapshot(uint flags, uint processId);
        [DllImport("kernel32.dll", EntryPoint = "Process32FirstW", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool Process32First(SafeFileHandle snapshot, ref ProcessEntry entry);
        [DllImport("kernel32.dll", EntryPoint = "Process32NextW", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool Process32Next(SafeFileHandle snapshot, ref ProcessEntry entry);
        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern SafeProcessHandle OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inheritHandle, uint processId);
        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetProcessTimes(SafeProcessHandle process, out FileTime creation, out FileTime exit, out FileTime kernel, out FileTime user);
        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern uint WaitForSingleObject(SafeProcessHandle handle, uint milliseconds);
    }
}
