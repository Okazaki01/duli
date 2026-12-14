using System.Buffers.Binary;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text.Json;

// Broker-side only. Open/Check must be supplied by the authorized task reader.
internal sealed record MixedInput(string Format, long Length, byte[] ExpectedHash,
    Func<CancellationToken, Task<Stream>> Open, Func<CancellationToken, Task<long>> Check);

#if DULI_R4_TRANSPORT_PROBE
// Historical R4 experiment. The product build has no external converter hook.
internal delegate Task<IReadOnlyList<MixedTaskInputStat>> MixedExchange(Stream input, StreamReader replies, CancellationToken cancelled);
internal delegate Task<IReadOnlyList<MixedTaskInputStat>> MixedTransport(MixedExchange exchange, CancellationToken cancelled);
internal static class MixedInputProcessor
{
    internal static async Task<IReadOnlyList<MixedTaskInputStat>> ProcessInputs(
        IReadOnlyList<MixedInput> inputs, CancellationToken cancelled,
        MixedTransport transport)
    {
        if (inputs.Count is < 1 or > 16 || inputs.Any(i=>i.Length is < 1 or > 67108864 || i.ExpectedHash.Length != 32))
            throw new InvalidDataException("MIXED_INPUT_LIMIT");
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancelled);
        deadline.CancelAfter(TimeSpan.FromSeconds(75));
        var token = deadline.Token;
        // The caller acquires task execution authority before this method. Check again on
        // both sides of every read, even when the Stream serves an already-decrypted block.
        async Task<long> Window()
        {
            long until = Stopwatch.GetTimestamp() + 4 * Stopwatch.Frequency;
            foreach (var input in inputs) until=Math.Min(until,await input.Check(token));
            if(until<=Stopwatch.GetTimestamp()) throw new UnauthorizedAccessException("MIXED_PERMIT_EXPIRED");
            return until;
        }
        var checkedHashes=new List<List<byte[]>>();
        try {
        foreach(var input in inputs) checkedHashes.Add(await Preflight(input,Window,token));
            return await transport(async (pipe,replies,active) => {
                for(int i=0;i<inputs.Count;i++)
                    await Send(pipe,replies,inputs[i],checkedHashes[i],Window,active);
                pipe.Close();
                var rows=JsonSerializer.Deserialize<long[][]>(await ReadReply(replies,1024,active));
                if(rows==null || rows.Length!=inputs.Count) throw new IOException("MIXED_RESULT_INVALID");
                var result=new List<MixedTaskInputStat>();
                for(int n=0;n<rows.Length;n++) {
                    if(rows[n].Length!=2 || rows[n][0]!=inputs[n].Length || rows[n][1]<0 || rows[n][1]>rows[n][0])
                        throw new IOException("MIXED_RESULT_INVALID");
                    result.Add(new(inputs[n].Format,rows[n][0],rows[n][1]));
                }
                await Window();
                return result;
            },token);
        } finally {
            foreach(var hashes in checkedHashes) foreach(var h in hashes) CryptographicOperations.ZeroMemory(h);
        }
    }
    private static async Task<string> ReadReply(StreamReader reader,int limit,CancellationToken token)
    {
        var chars=new char[limit+1];
        for(int i=0;i<chars.Length;i++) {
            if(await reader.ReadAsync(chars.AsMemory(i,1),token)!=1) break;
            if(chars[i]=='\n') return new string(chars,0,i);
        }
        throw new InvalidDataException("MIXED_CONVERTER_PROTOCOL");
    }
    private static async Task<List<byte[]>> Preflight(MixedInput input,Func<Task<long>> window,CancellationToken token)
    {
        await window();
        using var source=await input.Open(token);
        if(!source.CanSeek || source.Length!=input.Length) throw new InvalidDataException("MIXED_VERIFIED_SEEKABLE_INPUT_REQUIRED");
        source.Position=0;
        using var hash=IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var block=new byte[65536];
        var digests=new List<byte[]>();
        try {
            long remaining=input.Length;
            while(remaining>0) {
                await window();
                int count=(int)Math.Min(remaining,block.Length);
                await source.ReadExactlyAsync(block.AsMemory(0,count),token);
                await window();
                hash.AppendData(block,0,count);
                digests.Add(SHA256.HashData(block.AsSpan(0,count)));
                remaining-=count;
            }
            await window();
            if(await source.ReadAsync(block.AsMemory(0,1),token)!=0 ||
                !CryptographicOperations.FixedTimeEquals(hash.GetHashAndReset(),input.ExpectedHash))
                throw new InvalidDataException("MIXED_INPUT_CHANGED");
            return digests;
        } catch {
            foreach(var digest in digests) CryptographicOperations.ZeroMemory(digest);
            throw;
        } finally {CryptographicOperations.ZeroMemory(block);}
    }
    private static async Task Send(Stream pipe,StreamReader replies,MixedInput input,List<byte[]> digests,Func<Task<long>> window,CancellationToken token)
    {
        await window();
        using var source=await input.Open(token);
        var header=new byte[9];
        header[0]=(byte)(input.Format is "txt" or "md" or "csv"?1:0);
        BinaryPrimitives.WriteInt64BigEndian(header.AsSpan(1),input.Length);
        var block=new byte[65536];
        try {
            await pipe.WriteAsync(header,token);
            long remaining=input.Length;
            foreach(var expected in digests) {
                long until=await window();
                int count=(int)Math.Min(remaining,block.Length);
                await source.ReadExactlyAsync(block.AsMemory(0,count),token);
                until=Math.Min(until,await window());
                if(!CryptographicOperations.FixedTimeEquals(SHA256.HashData(block.AsSpan(0,count)),expected))
                    throw new InvalidDataException("MIXED_INPUT_CHANGED");
                var ms=Math.Min(3500,(until-Stopwatch.GetTimestamp())*1000/Stopwatch.Frequency);
                if(ms<=0) throw new UnauthorizedAccessException("MIXED_PERMIT_EXPIRED");
                long expiry=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()+ms;
                var permit=new byte[12];
                BinaryPrimitives.WriteInt64BigEndian(permit,expiry);
                BinaryPrimitives.WriteInt32BigEndian(permit.AsSpan(8),count);
                await pipe.WriteAsync(permit,token);
                await pipe.WriteAsync(block.AsMemory(0,count),token);
                await pipe.FlushAsync(token);
                if(await ReadReply(replies,2,token)!="OK") throw new IOException("MIXED_CONVERTER_ACK_MISSING");
                remaining-=count;
            }
        } finally {
            CryptographicOperations.ZeroMemory(block);
        }
    }
}
#endif
