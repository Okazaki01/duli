using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using System.Reflection;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using Windows.Data.Pdf;
using Windows.Storage.Streams;

// The actual archive validator only needs this project's existing size constant.
internal static class ProtectedBundle { internal const long MaxBytes = 64L * 1024 * 1024; }

internal static class Probe
{
    static void Check(bool test, string message) { if (!test) throw new Exception(message); }
    static void Reject(Action action)
    {
        try { action(); }
        catch (InvalidDataException) { return; }
        throw new Exception("expected input rejection");
    }

    [STAThread]
    static void Main(string[] args)
    {
        string[] formats = ["txt", "md", "csv", "pdf", "docx", "pptx", "xlsx", "png", "jpg"];
        MixedTaskInputStat[] input = [new("txt", 12345, 7), new("csv", 98765, 13), new("pdf", 200123, 34)];
        MixedTaskInputStat[] changed = [new("txt", 12346, 8), input[1], input[2]];
        MixedTaskInputStat[] maximum = Enumerable.Range(0, 16).Select(i => new MixedTaskInputStat("jpeg", long.MaxValue - i, long.MaxValue - i)).ToArray();
        MixedTaskInputStat[] maximumChanged = maximum.ToArray();
        maximumChanged[15] = maximumChanged[15] with { Bytes = maximumChanged[15].Bytes - 88, Lines = maximumChanged[15].Lines - 77 };
        if (args is ["image"] or ["image-max"])
        {
            byte[] image = MixedTaskOutput.Generate("png", args[0] == "image-max" ? maximum : input);
            try { Console.Write(Convert.ToBase64String(image)); }
            finally { CryptographicOperations.ZeroMemory(image); }
            return;
        }
        Check(MixedTaskOutput.RasterKnownBudgetBytes <= MixedTaskOutput.RasterSlotBytes, "raster budget");
        Console.Error.WriteLine($"raster: {MixedTaskOutput.RasterWidth}x{MixedTaskOutput.RasterMaxHeight} max; two BGRA frames + 256 KiB stream + 64 KiB reserve = {MixedTaskOutput.RasterKnownBudgetBytes} / {MixedTaskOutput.RasterSlotBytes} bytes");
        CheckClearing();
        var output = new Dictionary<string, string>();
        foreach (string format in formats)
        {
            byte[] bytes = MixedTaskOutput.Generate(format, input);
            byte[] again = MixedTaskOutput.Generate(format, input);
            byte[] different = MixedTaskOutput.Generate(format, changed);
            byte[] maximumBytes = MixedTaskOutput.Generate(format, maximum);
            byte[]? maximumChangedBytes = format is "png" or "jpg" or "pdf" ? MixedTaskOutput.Generate(format, maximumChanged) : null;
            try
            {
                Check(bytes.SequenceEqual(again), format + " is not deterministic on this machine");
                Check(!bytes.SequenceEqual(different), format + " did not change with input");
                Check(bytes.Length <= MixedTaskOutput.MaxOutputBytes && maximumBytes.Length <= MixedTaskOutput.MaxOutputBytes, format + " exceeds limit");
                if (format is "docx" or "pptx" or "xlsx")
                {
                    using var stream = new MemoryStream(bytes, false);
                    using var archive = new SafeArchive(stream, true);
                    archive.ValidateOfficeType(format);
                    archive.VerifyEntries(() => { }, false);
                    foreach (var entry in archive.Entries.Where(e => e.FullName.EndsWith(".xml", StringComparison.Ordinal) || e.FullName.EndsWith(".rels", StringComparison.Ordinal)))
                    {
                        using var xml = archive.Xml(entry.FullName);
                        while (xml.Read()) { }
                    }
                }
                if (format is "png" or "jpg")
                {
                    using var image = new MemoryStream(bytes, false);
                    var decoder = BitmapDecoder.Create(image, BitmapCreateOptions.None, BitmapCacheOption.OnLoad);
                    Check(decoder.Frames.Count == 1 && decoder.Frames[0].PixelWidth == MixedTaskOutput.RasterWidth && decoder.Frames[0].PixelHeight == MixedTaskOutput.RasterTop + input.Length * MixedTaskOutput.RasterLineHeight + MixedTaskOutput.RasterBottom, format + " decode failed");
                }
                if (format == "pdf")
                {
                    using var inputStream = new MemoryStream(bytes, false);
                    using var random = inputStream.AsRandomAccessStream();
                    var document = PdfDocument.LoadFromStreamAsync(random).AsTask().GetAwaiter().GetResult();
                    Check(document.PageCount == 1, "Windows PDF page count");
                    using var page = document.GetPage(0);
                    using var rendered = new InMemoryRandomAccessStream();
                    page.RenderToStreamAsync(rendered, new PdfPageRenderOptions { DestinationWidth = 306, DestinationHeight = 396 }).AsTask().GetAwaiter().GetResult();
                    Check(rendered.Size > 100, "Windows PDF render failed");
                    Console.Error.WriteLine("pdf: Windows PDF reader loaded and rendered page in memory");
                }
                output.Add(format, Convert.ToBase64String(bytes));
                output.Add(format + "_changed", Convert.ToBase64String(different));
                output.Add(format + "_max", Convert.ToBase64String(maximumBytes));
                if (maximumChangedBytes != null) output.Add(format + "_max_changed", Convert.ToBase64String(maximumChangedBytes));
                Console.Error.WriteLine($"{format}: {bytes.Length} bytes; max input {maximumBytes.Length} bytes; stable, changed, bounded");
            }
            finally
            {
                CryptographicOperations.ZeroMemory(bytes);
                CryptographicOperations.ZeroMemory(again);
                CryptographicOperations.ZeroMemory(different);
                CryptographicOperations.ZeroMemory(maximumBytes);
                if (maximumChangedBytes != null) CryptographicOperations.ZeroMemory(maximumChangedBytes);
            }
        }
        Reject(() => MixedTaskOutput.Generate("txt", []));
        Reject(() => MixedTaskOutput.Generate("txt", Enumerable.Repeat(input[0], 17).ToArray()));
        Reject(() => MixedTaskOutput.Generate("exe", input));
        Reject(() => MixedTaskOutput.Generate("txt", [new("arbitrary", 1, 1)]));
        Reject(() => MixedTaskOutput.Generate("txt", [new("txt", -1, 1)]));
        Reject(() => MixedTaskOutput.Generate("txt", [new("txt", 1, -1)]));
        Console.Error.WriteLine("invalid formats, values, and source counts rejected");
        // Converter workers may run without an STA synchronization context.
        Task.Run(() =>
        {
            foreach (var format in new[] { "png", "jpg", "pdf" })
            {
                byte[] bytes = MixedTaskOutput.Generate(format, input);
                CryptographicOperations.ZeroMemory(bytes);
            }
        }).GetAwaiter().GetResult();
        Console.Error.WriteLine("png/jpg/pdf also generated on an MTA worker thread");
        Console.Write(JsonSerializer.Serialize(output));
    }

    static void CheckClearing()
    {
        var buffer = typeof(MixedTaskOutput).GetMethod("Buffer", BindingFlags.NonPublic | BindingFlags.Static)!;
        byte[]? observed = null;
        Action<MemoryStream> write = stream =>
        {
            stream.Write([1, 2, 3, 4]);
            Check(stream.TryGetBuffer(out var segment), "test buffer access");
            observed = segment.Array;
        };
        var result = (byte[])buffer.Invoke(null, [write])!;
        Check(observed != null && observed.All(b => b == 0), "internal stream backing buffer was not cleared");
        CryptographicOperations.ZeroMemory(result);
        Check(result.All(b => b == 0), "caller output clear failed");
        observed = null;
        Action<MemoryStream> fail = stream => { write(stream); throw new IOException("synthetic failure"); };
        try { buffer.Invoke(null, [fail]); throw new Exception("synthetic failure was swallowed"); }
        catch (TargetInvocationException error) when (error.InnerException is IOException) { }
        Check(observed != null && observed.All(b => b == 0), "internal stream not cleared on failure");
        observed = null;
        Action<MemoryStream> exceed = stream =>
        {
            write(stream);
            stream.Write(new byte[MixedTaskOutput.MaxOutputBytes]);
        };
        try { buffer.Invoke(null, [exceed]); throw new Exception("oversize output was not rejected"); }
        catch (TargetInvocationException error) when (error.InnerException is InvalidDataException invalid && invalid.Message == "MIXED_OUTPUT_SIZE_LIMIT") { }
        Check(observed != null && observed.All(b => b == 0), "internal stream not cleared after oversize");

        var visual = new DrawingVisual();
        using (var drawing = visual.RenderOpen()) drawing.DrawRectangle(Brushes.Red, null, new Rect(0, 0, 8, 8));
        var bitmap = new RenderTargetBitmap(8, 8, 96, 96, PixelFormats.Pbgra32);
        bitmap.Render(visual);
        var pixels = new byte[8 * 8 * 4];
        bitmap.CopyPixels(pixels, 8 * 4, 0);
        Check(pixels.Any(b => b != 0), "bitmap setup failed");
        typeof(MixedTaskOutput).GetMethod("ClearBitmap", BindingFlags.NonPublic | BindingFlags.Static)!.Invoke(null, [bitmap]);
        bitmap.CopyPixels(pixels, 8 * 4, 0);
        Check(pixels.All(b => b == 0), "render target not cleared");
        CryptographicOperations.ZeroMemory(pixels);
        Console.Error.WriteLine("fixed backing storage zeroed on success/failure/oversize; caller output and render target cleared");
    }
}
