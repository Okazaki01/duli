using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;

// The trusted caller binds this opaque identity to the fixed version, and supplies
// Open/Check for that same version. The identity and expected hash stay local.
internal sealed record BuiltinMixedSource(string Id, MixedInput Input);

// Only fixed byte/line statistics are computed here. No input parser or command is run.
internal static class BuiltinMixedCalculation
{
    internal const int MaxInputs = 16;
    internal const long MaxInputBytes = 64L * 1024 * 1024;
    internal const long MaxTotalBytes = 256L * 1024 * 1024;
    internal const int BlockBytes = 64 * 1024;
    internal const int MaxSeconds = 75;

    private sealed record FixedSource(string Id, string Format, long Length, byte[] Hash,
        Func<CancellationToken, Task<Stream>> Open, Func<CancellationToken, Task<long>> Check);

    private static readonly HashSet<string> Formats = new(StringComparer.Ordinal)
        { "txt", "md", "csv", "pdf", "docx", "pptx", "xlsx", "png", "jpg", "jpeg", "webp", "zip" };
    private static readonly HashSet<string> OutputFormats = new(StringComparer.Ordinal)
        { "txt", "md", "csv", "docx", "pptx", "xlsx", "png", "jpg", "pdf" };

    // The caller must keep the real, independent watchdog alive and renew it only
    // with the combined deadline passed to renewWatchdog. Open must return a
    // dedicated stream whose Dispose clears any plaintext page cache (as does
    // AuthenticatedReadStream). writeCiphertext is trusted to encrypt the provided
    // bytes, observe its deadline and not retain them; candidate commit still needs
    // its own authority/fencing check. This method never returns plaintext output.
    internal static async Task ComputeAndWrite(
        IReadOnlyList<BuiltinMixedSource> inputs, string outputFormat,
        Action<long> renewWatchdog,
        Func<ReadOnlyMemory<byte>, long, CancellationToken, Task> writeCiphertext,
        CancellationToken cancelled)
    {
        ArgumentNullException.ThrowIfNull(inputs);
        ArgumentNullException.ThrowIfNull(outputFormat);
        ArgumentNullException.ThrowIfNull(renewWatchdog);
        ArgumentNullException.ThrowIfNull(writeCiphertext);
        string resultFormat = outputFormat.ToLowerInvariant();
        if (inputs.Count is < 1 or > MaxInputs || !OutputFormats.Contains(resultFormat))
            throw new InvalidDataException("MIXED_CALCULATION_LIMIT");

        var fixedSources = new List<FixedSource>(inputs.Count);
        try
        {
            var ids = new HashSet<string>(StringComparer.Ordinal);
            long total = 0;
            foreach (var item in inputs)
            {
                if (item == null || string.IsNullOrWhiteSpace(item.Id) || item.Id.Length > 128 || !ids.Add(item.Id) || item.Input == null)
                    throw new InvalidDataException("MIXED_SOURCE_ID_INVALID");
                var source = item.Input;
                string? format = source.Format?.ToLowerInvariant();
                if (format == null || !Formats.Contains(format) || source.Length is < 1 or > MaxInputBytes ||
                    source.ExpectedHash == null || source.ExpectedHash.Length != 32 || source.Open == null || source.Check == null)
                    throw new InvalidDataException("MIXED_INPUT_LIMIT");
                total = checked(total + source.Length);
                if (total > MaxTotalBytes) throw new InvalidDataException("MIXED_TOTAL_LIMIT");
                fixedSources.Add(new(item.Id, format, source.Length, source.ExpectedHash.ToArray(), source.Open, source.Check));
            }

            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancelled);
            timeout.CancelAfter(TimeSpan.FromSeconds(MaxSeconds));
            CancellationToken token = timeout.Token;
            long hardDeadline = Stopwatch.GetTimestamp() + MaxSeconds * Stopwatch.Frequency;
            var sourceDeadlines = Enumerable.Repeat(long.MaxValue, fixedSources.Count).ToArray();

            void Alive(long until)
            {
                token.ThrowIfCancellationRequested();
                if (Stopwatch.GetTimestamp() >= until) throw new UnauthorizedAccessException("MIXED_PERMIT_EXPIRED");
            }

            // A fresh response for one source cannot revive an expired window from
            // another, nor can a late response revive its own preceding window.
            async Task<long> CheckAll()
            {
                long previous = Math.Min(hardDeadline, sourceDeadlines.Min());
                Alive(previous);
                for (int i = 0; i < fixedSources.Count; i++)
                {
                    long began = Stopwatch.GetTimestamp();
                    long proposed = await fixedSources[i].Check(token).ConfigureAwait(false);
                    Alive(previous);
                    // The response cannot extend a window from a slow request.
                    proposed = Math.Min(proposed, began + 4 * Stopwatch.Frequency);
                    if (proposed <= Stopwatch.GetTimestamp()) throw new UnauthorizedAccessException("MIXED_PERMIT_EXPIRED");
                    sourceDeadlines[i] = proposed;
                    previous = Math.Min(hardDeadline, sourceDeadlines.Min());
                    Alive(previous);
                }
                renewWatchdog(previous);
                Alive(previous);
                return previous;
            }

            var stats = new List<MixedTaskInputStat>(fixedSources.Count);
            foreach (var source in fixedSources)
                stats.Add(await Count(source, CheckAll, Alive, token).ConfigureAwait(false));

            // Count owns and disposes the last input stream and clears its block
            // before returning, so input page caches are not held during encoding.
            long beforeEncoding = await CheckAll().ConfigureAwait(false);
            byte[] output = MixedTaskOutput.Generate(resultFormat, stats);
            try
            {
                Alive(beforeEncoding);
                long beforeWrite = await CheckAll().ConfigureAwait(false);
                await writeCiphertext(output, beforeWrite, token).ConfigureAwait(false);
                Alive(beforeWrite);
                await CheckAll().ConfigureAwait(false);
            }
            finally { CryptographicOperations.ZeroMemory(output); }
        }
        finally
        {
            foreach (var source in fixedSources) CryptographicOperations.ZeroMemory(source.Hash);
        }
    }

    private static async Task<MixedTaskInputStat> Count(FixedSource source,
        Func<Task<long>> checkAll, Action<long> alive, CancellationToken token)
    {
        long until = await checkAll().ConfigureAwait(false);
        using Stream stream = await source.Open(token).ConfigureAwait(false);
        alive(until);
        if (!stream.CanRead || !stream.CanSeek || stream.Length != source.Length)
            throw new InvalidDataException("MIXED_VERIFIED_SEEKABLE_INPUT_REQUIRED");
        stream.Position = 0;
        byte[] block = new byte[BlockBytes];
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        try
        {
            bool text = source.Format is "txt" or "md" or "csv";
            byte last = 0;
            long remaining = source.Length, lines = 0;
            while (remaining > 0)
            {
                until = await checkAll().ConfigureAwait(false);
                int requested = (int)Math.Min(remaining, block.Length);
                int read = await stream.ReadAsync(block.AsMemory(0, requested), token).ConfigureAwait(false);
                alive(until);
                await checkAll().ConfigureAwait(false);
                if (read <= 0 || read > requested) throw new InvalidDataException("MIXED_INPUT_CHANGED");
                hash.AppendData(block, 0, read);
                if (text)
                {
                    for (int i = 0; i < read; i++) if (block[i] == (byte)'\n') lines++;
                    last = block[read - 1];
                }
                remaining -= read;
                CryptographicOperations.ZeroMemory(block);
            }
            until = await checkAll().ConfigureAwait(false);
            int trailing = await stream.ReadAsync(block.AsMemory(0, 1), token).ConfigureAwait(false);
            alive(until);
            await checkAll().ConfigureAwait(false);
            byte[] actual = hash.GetHashAndReset();
            try
            {
                if (trailing != 0 || !CryptographicOperations.FixedTimeEquals(actual, source.Hash))
                    throw new InvalidDataException("MIXED_INPUT_CHANGED");
            }
            finally { CryptographicOperations.ZeroMemory(actual); }
            if (text && last != (byte)'\n') lines++;
            return new(source.Format, source.Length, lines);
        }
        finally { CryptographicOperations.ZeroMemory(block); }
    }
}
