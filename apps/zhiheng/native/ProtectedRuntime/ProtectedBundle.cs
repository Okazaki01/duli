using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Runtime.InteropServices;

sealed class ProtectedBundle : IDisposable
{
    public const int HeaderCapacity = 512 * 1024;
    public const int DataOffset = 12 + HeaderCapacity;
    public const long MaxBytes = 64L * 1024 * 1024;
    public static readonly string[] Formats = ["pdf", "docx", "pptx", "xlsx", "png", "jpg", "jpeg", "webp", "txt", "md", "csv", "zip"];
    public JsonObject Header { get; }
    public long Length { get; }
    readonly FileStream? file;
    readonly long[] offsets;
    readonly object gate = new();
    public ProtectedBundle(string path)
    {
        file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (file.Length > DataOffset + MaxBytes) throw new InvalidDataException("BUNDLE_LIMIT");
        var prefix = new byte[12]; file.ReadExactly(prefix); file.Position = 0;
        if (Encoding.ASCII.GetString(prefix, 0, 8) == "DULIRA2\n")
        {
            var length = BitConverter.ToInt32(prefix, 8);
            if (length < 1 || length > HeaderCapacity) throw new InvalidDataException("BUNDLE_HEADER");
            var bytes = new byte[DataOffset]; file.ReadExactly(bytes);
            if (bytes.AsSpan(12 + length).ContainsAnyExcept((byte)0)) throw new InvalidDataException("BUNDLE_PADDING");
            Header = JsonNode.Parse(bytes.AsSpan(12, length))!.AsObject();
            if (Header["protocol"]?.GetValue<string>() != "DULI-RA-2") throw new InvalidDataException("BUNDLE_PROTOCOL");
        }
        else
        {
            if (file.Length > 2 * 1024 * 1024) throw new InvalidDataException("LEGACY_LIMIT");
            using var reader = new StreamReader(file, leaveOpen: true); Header = JsonNode.Parse(reader.ReadToEnd())!.AsObject();
            if (Header["protocol"]?.GetValue<string>() != "DULI-RA-1") throw new InvalidDataException("BUNDLE_PROTOCOL");
        }
        Validate(Header);
        var chunks = Header["chunks"]!.AsArray(); offsets = new long[chunks.Count]; long offset = DataOffset;
        for (int i = 0; i < chunks.Count; i++) { offsets[i] = offset; offset += chunks[i]!["length"]!.GetValue<int>(); }
        Length = offset - DataOffset;
        if (Header["protocol"]!.GetValue<string>() == "DULI-RA-2" && file.Length != offset) throw new InvalidDataException("BUNDLE_TRUNCATED");
    }
    public static void Validate(JsonObject header)
    {
        var allowed = new HashSet<string>(["protocol", "protection", "delivery", "version", "realm", "representation", "keyRecord", "chunks", "seal"]);
        if (header.Any(pair => !allowed.Contains(pair.Key)) || header["protection"]?.GetValue<string>() != "PROTECTED") throw new InvalidDataException("PROTECTED_CONTAINER_REQUIRED");
        var legacy = header["protocol"]?.GetValue<string>() == "DULI-RA-1";
        if (!legacy && header["protocol"]?.GetValue<string>() != "DULI-RA-2") throw new InvalidDataException("BUNDLE_PROTOCOL");
        foreach (var field in new[] { "delivery", "version", "realm", "keyRecord" }) if (!Guid.TryParse(header[field]?.GetValue<string>(), out _)) throw new InvalidDataException("BUNDLE_ID");
        var format = header["representation"]!.GetValue<string>();
        if (!Formats.Contains(format) || legacy && format != "pdf") throw new InvalidDataException("BUNDLE_FORMAT");
        var chunks = header["chunks"]!.AsArray(); if (chunks.Count < 1 || chunks.Count > (legacy ? 16 : 1024)) throw new InvalidDataException("BUNDLE_LIMIT");
        long total = 0; var slots = new HashSet<string>();var blockSize=chunks[0]!["length"]!.GetValue<int>();if(!legacy&&chunks.Count>1&&blockSize!=65536&&blockSize!=262144)throw new InvalidDataException("BUNDLE_BLOCK_SIZE");
        for (int i = 0; i < chunks.Count; i++)
        {
            var chunk = chunks[i]!.AsObject();
            if (chunk.Any(pair => !new[] { "index", "slot", "length", "nonce", "tag", "hash", legacy ? "ciphertext" : "" }.Contains(pair.Key))) throw new InvalidDataException("CHUNK_FIELDS");
            var length = chunk["length"]!.GetValue<int>(); var slot = chunk["slot"]!.GetValue<string>();
            if (chunk["index"]!.GetValue<int>() != i || !Guid.TryParse(slot, out _) || !slots.Add(slot) || length < 1 || length > (legacy?65536:262144) || length>blockSize || i < chunks.Count - 1 && length != (legacy?65536:blockSize)) throw new InvalidDataException("MANIFEST_ORDER");
            if (Convert.FromBase64String(chunk["nonce"]!.GetValue<string>()).Length != 12 || Convert.FromBase64String(chunk["tag"]!.GetValue<string>()).Length != 16 || !System.Text.RegularExpressions.Regex.IsMatch(chunk["hash"]!.GetValue<string>(), "^[a-f0-9]{64}$")) throw new InvalidDataException("CHUNK_FIELDS");
            total += length;
        }
        if (total > (legacy ? 1024 * 1024 : MaxBytes)) throw new InvalidDataException("BUNDLE_LIMIT");
    }
    public byte[] ReadCipher(int index)
    {
        var chunk = Header["chunks"]![index]!; byte[] bytes;
        if (Header["protocol"]!.GetValue<string>() == "DULI-RA-1") bytes = Convert.FromBase64String(chunk["ciphertext"]!.GetValue<string>());
        else { bytes = new byte[chunk["length"]!.GetValue<int>()]; lock (gate) { file!.Position = offsets[index]; file.ReadExactly(bytes); } }
        if (bytes.Length != chunk["length"]!.GetValue<int>() || Program.Hash(bytes) != chunk["hash"]!.GetValue<string>()) throw new CryptographicException("CIPHERTEXT_INTEGRITY");
        return bytes;
    }
    public static byte[] HeaderBytes(JsonObject header)
    {
        var json = Encoding.UTF8.GetBytes(header.ToJsonString(Program.Json)); if (json.Length > HeaderCapacity) throw new InvalidDataException("BUNDLE_HEADER_LIMIT");
        var bytes = new byte[DataOffset]; Encoding.ASCII.GetBytes("DULIRA2\n").CopyTo(bytes, 0); BitConverter.GetBytes(json.Length).CopyTo(bytes, 8); json.CopyTo(bytes, 12); return bytes;
    }
    public void Dispose() => file?.Dispose();
}

// Only the currently requested authenticated block is retained; no plaintext scratch file.
sealed class AuthenticatedReadStream(long length, Func<int, Task<byte[]>> load, Action alive,int blockSize=65536) : Stream
{
    readonly object gate = new(); byte[]? block; int blockIndex = -1; long position; bool closed;
    public override bool CanRead => !closed; public override bool CanSeek => !closed; public override bool CanWrite => false;
    public override long Length => length;
    public override long Position { get { lock (gate) return position; } set => Seek(value, SeekOrigin.Begin); }
    public int CachedBytes => block?.Length ?? 0;
    public override int Read(byte[] buffer, int offset, int count) => Read(buffer.AsSpan(offset, count));
    public override int Read(Span<byte> destination)
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(closed, this); alive(); int copied = 0;
            while (copied < destination.Length && position < length)
            {
                alive(); int index = checked((int)(position / blockSize));
                if (blockIndex != index) { if (block != null) CryptographicOperations.ZeroMemory(block); block = null; blockIndex = -1; block = Task.Run(() => load(index)).GetAwaiter().GetResult(); alive(); blockIndex = index; }
                int start = (int)(position % blockSize), take = Math.Min(destination.Length - copied, block!.Length - start);
                block.AsSpan(start, take).CopyTo(destination[copied..]); copied += take; position += take;
            }
            return copied;
        }
    }
    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken token) => Task.Run(() => { token.ThrowIfCancellationRequested(); return Read(buffer, offset, count); }, token);
    public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken token = default) => new(Task.Run(() => { token.ThrowIfCancellationRequested(); return Read(buffer.Span); }, token));
    public override long Seek(long offset, SeekOrigin origin) { lock (gate) { alive(); var target = origin switch { SeekOrigin.Begin => offset, SeekOrigin.Current => position + offset, SeekOrigin.End => length + offset, _ => throw new ArgumentOutOfRangeException(nameof(origin)) }; if (target < 0 || target > length) throw new IOException("SEEK_LIMIT"); return position = target; } }
    public override void Flush() { }
    public override void SetLength(long value) => throw new NotSupportedException(); public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    protected override void Dispose(bool disposing) { lock (gate) { closed = true; if (block != null) CryptographicOperations.ZeroMemory(block); block = null; } base.Dispose(disposing); }
}

sealed class ViewerSlot : IDisposable
{
    [DllImport("ntdll.dll")]static extern int NtQueryObject(nint handle,int informationClass,nint buffer,int length,out int required);
    readonly Mutex mutex; bool disposed;
    ViewerSlot(Mutex mutex) { this.mutex = mutex; }
    public string KernelName{
        get{_=NtQueryObject(mutex.SafeWaitHandle.DangerousGetHandle(),1,0,0,out int required);if(required<16||required>65536)throw new InvalidOperationException("BUDGET_NAMESPACE_PROBE");var buffer=Marshal.AllocHGlobal(required);try{if(NtQueryObject(mutex.SafeWaitHandle.DangerousGetHandle(),1,buffer,required,out _)!=0)throw new InvalidOperationException("BUDGET_NAMESPACE_PROBE");var size=(ushort)Marshal.ReadInt16(buffer);return Marshal.PtrToStringUni(Marshal.ReadIntPtr(buffer,IntPtr.Size==8?8:4),size/2)??"";}finally{Marshal.FreeHGlobal(buffer);}}
    }
    public static ViewerSlot Acquire()
    {
        // Machine namespace; never fall back to Local if another logon cannot open it.
        for (int i = 0; i < 4; i++) { var value = new Mutex(false, @"Global\DULI-PROTECTED-2MIB-" + i); bool owns; try { owns = value.WaitOne(0); } catch (AbandonedMutexException) { owns = true; } if (owns) return new ViewerSlot(value); value.Dispose(); }
        throw new InvalidOperationException("PROTECTED_VIEWER_CAPACITY");
    }
    public void Dispose() { if (disposed) return; disposed = true; mutex.ReleaseMutex(); mutex.Dispose(); }
}
