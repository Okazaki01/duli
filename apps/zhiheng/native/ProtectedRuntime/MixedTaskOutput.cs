using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;

// Statistics are produced by the authorized reader, not inferred from names or claims.
internal sealed record MixedTaskInputStat(string Format, long Bytes, long Lines);

internal static class MixedTaskOutput
{
    internal const int MaxInputs = 16;
    internal const int MaxOutputBytes = 256 * 1024;
    internal const int RasterWidth = 520;
    internal const int RasterTop = 121;
    internal const int RasterLineHeight = 17;
    internal const int RasterBottom = 20;
    internal const int RasterMaxHeight = RasterTop + MaxInputs * RasterLineHeight + RasterBottom;
    // Two full Pbgra32 frames, one bounded output buffer and 64 KiB spare for small
    // explicit work buffers are below one 2 MiB slot. WPF/codec internal allocations
    // are opaque and this is not a bound on the process's total committed memory.
    internal const int RasterKnownBudgetBytes = 2 * RasterWidth * RasterMaxHeight * 4 + MaxOutputBytes + 64 * 1024;
    internal const int RasterSlotBytes = 2 * 1024 * 1024;
    static readonly UTF8Encoding Utf8 = new(false, true);
    static readonly HashSet<string> InputFormats = new(StringComparer.OrdinalIgnoreCase)
        { "txt", "md", "csv", "pdf", "docx", "pptx", "xlsx", "png", "jpg", "jpeg", "webp", "zip" };
    static readonly DateTimeOffset ZipEpoch = new(1980, 1, 1, 0, 0, 0, TimeSpan.Zero);

    // Caller owns the returned plaintext bytes and must ZeroMemory them in a finally block.
    // This method clears explicit temporary byte buffers and its render target, but managed
    // strings, framework codec buffers and hidden bitmap copies cannot be guaranteed erasable.
    // No temporary file is created. Determinism is scoped to the same runtime/font environment.
    internal static byte[] Generate(string format, IReadOnlyList<MixedTaskInputStat> inputs)
    {
        ArgumentNullException.ThrowIfNull(format);
        ArgumentNullException.ThrowIfNull(inputs);
        if (inputs.Count is < 1 or > MaxInputs) throw new InvalidDataException("MIXED_OUTPUT_INPUT_LIMIT");
        var rows = new Row[inputs.Count];
        for (int i = 0; i < rows.Length; i++)
        {
            var item = inputs[i] ?? throw new InvalidDataException("MIXED_OUTPUT_INPUT");
            if (item.Format == null || !InputFormats.Contains(item.Format) || item.Bytes < 0 || item.Lines < 0)
                throw new InvalidDataException("MIXED_OUTPUT_INPUT");
            rows[i] = new Row(i + 1, item.Format.ToUpperInvariant(), item.Bytes, item.Lines);
        }
        byte[] result = format.ToLowerInvariant() switch
        {
            "txt" => Utf8.GetBytes(Text(rows)),
            "md" => Utf8.GetBytes(Markdown(rows)),
            "csv" => Utf8.GetBytes(Csv(rows)),
            "docx" => Word(rows),
            "pptx" => Presentation(rows),
            "xlsx" => Workbook(rows),
            "png" => Picture(rows, false),
            "jpg" => Picture(rows, true),
            "pdf" => Pdf(rows),
            _ => throw new InvalidDataException("MIXED_OUTPUT_FORMAT")
        };
        if (result.Length <= MaxOutputBytes) return result;
        CryptographicOperations.ZeroMemory(result);
        throw new InvalidDataException("MIXED_OUTPUT_SIZE_LIMIT");
    }

    readonly record struct Row(int Number, string Format, long Bytes, long Lines)
    {
        internal string NumberText => Number.ToString(CultureInfo.InvariantCulture);
        internal string BytesText => Bytes.ToString(CultureInfo.InvariantCulture);
        internal string LinesText => Lines.ToString(CultureInfo.InvariantCulture);
    }

    static string Text(Row[] rows) =>
        "学习素材处理清单\n仅统计本次已授权且实际读取的素材；不包含素材原文。\n素材数量：" + rows.Length.ToString(CultureInfo.InvariantCulture) +
        "\n序号\t格式\t实际读取字节数\t行数\n" +
        string.Concat(rows.Select(r => $"{r.NumberText}\t{r.Format}\t{r.BytesText}\t{r.LinesText}\n"));

    static string Markdown(Row[] rows) =>
        "# 学习素材处理清单\n\n仅统计本次已授权且实际读取的素材；不包含素材原文。\n\n素材数量：" + rows.Length.ToString(CultureInfo.InvariantCulture) +
        "\n\n| 序号 | 格式 | 实际读取字节数 | 行数 |\n| ---: | :--- | ---: | ---: |\n" +
        string.Concat(rows.Select(r => $"| {r.NumberText} | {r.Format} | {r.BytesText} | {r.LinesText} |\n"));

    static string Csv(Row[] rows) => "序号,格式,实际读取字节数,行数\r\n" +
        string.Concat(rows.Select(r => $"{r.NumberText},{r.Format},{r.BytesText},{r.LinesText}\r\n"));

    // ZipArchive writes only to an in-memory stream; entry order and timestamps are fixed.
    static byte[] Package(Action<ZipArchive> write) => Buffer(stream =>
    {
        using var archive = new ZipArchive(stream, ZipArchiveMode.Create, true, Utf8);
        write(archive);
    });

    static byte[] Buffer(Action<MemoryStream> write)
    {
        // A fixed-size backing store prevents geometric stream growth from silently
        // multiplying the maximum plaintext output footprint.
        var storage = new byte[MaxOutputBytes];
        using var stream = new MemoryStream(storage, 0, storage.Length, true, true);
        stream.SetLength(0);
        try
        {
            try { write(stream); }
            catch (NotSupportedException error) { throw new InvalidDataException("MIXED_OUTPUT_SIZE_LIMIT", error); }
            return stream.ToArray();
        }
        finally { CryptographicOperations.ZeroMemory(storage); }
    }

    static void Entry(ZipArchive zip, string path, string xml)
    {
        var entry = zip.CreateEntry(path, CompressionLevel.Optimal);
        entry.LastWriteTime = ZipEpoch;
        byte[] bytes = Utf8.GetBytes(xml);
        try { using var stream = entry.Open(); stream.Write(bytes); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    static string Rel(string id, string type, string target) =>
        $"<Relationship Id=\"{id}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/{type}\" Target=\"{target}\"/>";
    static string Rels(string body) => "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">" + body + "</Relationships>";
    static string Override(string path, string type) => $"<Override PartName=\"/{path}\" ContentType=\"application/vnd.openxmlformats-officedocument.{type}+xml\"/>";
    static string Types(string parts) => "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/>" + parts + "</Types>";

    static byte[] Word(Row[] rows) => Package(zip =>
    {
        Entry(zip, "[Content_Types].xml", Types(Override("word/document.xml", "wordprocessingml.document.main")));
        Entry(zip, "_rels/.rels", Rels(Rel("rId1", "officeDocument", "word/document.xml")));
        static string Paragraph(string text, bool bold = false) => "<w:p><w:r><w:rPr>" + (bold ? "<w:b/>" : "") + "<w:sz w:val=\"22\"/></w:rPr><w:t xml:space=\"preserve\">" + text + "</w:t></w:r></w:p>";
        string body = Paragraph("学习素材处理清单", true) + Paragraph("仅统计本次已授权且实际读取的素材；不包含素材原文。") +
            Paragraph("素材数量：" + rows.Length.ToString(CultureInfo.InvariantCulture)) + Paragraph("序号    格式    实际读取字节数    行数", true) +
            string.Concat(rows.Select(r => Paragraph($"{r.NumberText}    {r.Format}    {r.BytesText}    {r.LinesText}")));
        Entry(zip, "word/document.xml", "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body>" + body + "<w:sectPr><w:pgSz w:w=\"11906\" w:h=\"16838\"/><w:pgMar w:top=\"1134\" w:right=\"1134\" w:bottom=\"1134\" w:left=\"1134\"/></w:sectPr></w:body></w:document>");
    });

    static byte[] Workbook(Row[] rows) => Package(zip =>
    {
        Entry(zip, "[Content_Types].xml", Types(Override("xl/workbook.xml", "spreadsheetml.sheet.main") + Override("xl/worksheets/sheet1.xml", "spreadsheetml.worksheet")));
        Entry(zip, "_rels/.rels", Rels(Rel("rId1", "officeDocument", "xl/workbook.xml")));
        Entry(zip, "xl/workbook.xml", "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><sheets><sheet name=\"处理清单\" sheetId=\"1\" r:id=\"rId1\"/></sheets></workbook>");
        Entry(zip, "xl/_rels/workbook.xml.rels", Rels(Rel("rId1", "worksheet", "worksheets/sheet1.xml")));
        static string Cell(string address, string value) => $"<c r=\"{address}\" t=\"inlineStr\"><is><t>{value}</t></is></c>";
        string data = "<row r=\"1\">" + Cell("A1", "序号") + Cell("B1", "格式") + Cell("C1", "实际读取字节数") + Cell("D1", "行数") + "</row>" +
            string.Concat(rows.Select(r =>
            {
                string n = (r.Number + 1).ToString(CultureInfo.InvariantCulture);
                // Inline text preserves all 19 decimal digits; Excel numeric cells round after 15.
                return $"<row r=\"{n}\">" + Cell("A" + n, r.NumberText) + Cell("B" + n, r.Format) + Cell("C" + n, r.BytesText) + Cell("D" + n, r.LinesText) + "</row>";
            }));
        Entry(zip, "xl/worksheets/sheet1.xml", "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><cols><col min=\"1\" max=\"1\" width=\"10\" customWidth=\"1\"/><col min=\"2\" max=\"2\" width=\"14\" customWidth=\"1\"/><col min=\"3\" max=\"4\" width=\"24\" customWidth=\"1\"/></cols><sheetData>" + data + "</sheetData></worksheet>");
    });

    const string Drawing = "http://schemas.openxmlformats.org/drawingml/2006/main";
    const string PresentationNs = "http://schemas.openxmlformats.org/presentationml/2006/main";
    const string OfficeRel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const string EmptyShapes = "<p:nvGrpSpPr><p:cNvPr id=\"1\" name=\"\"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"0\" cy=\"0\"/><a:chOff x=\"0\" y=\"0\"/><a:chExt cx=\"0\" cy=\"0\"/></a:xfrm></p:grpSpPr>";

    static string Shape(int id, int y, string text, int size, bool bold = false) =>
        $"<p:sp><p:nvSpPr><p:cNvPr id=\"{id}\" name=\"Text {id}\"/><p:cNvSpPr txBox=\"1\"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x=\"640000\" y=\"{y}\"/><a:ext cx=\"10900000\" cy=\"480000\"/></a:xfrm><a:prstGeom prst=\"rect\"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr lIns=\"0\" rIns=\"0\" tIns=\"0\" bIns=\"0\"/><a:lstStyle/><a:p><a:r><a:rPr lang=\"zh-CN\" sz=\"{size}\"{(bold ? " b=\"1\"" : "")}><a:solidFill><a:srgbClr val=\"202C31\"/></a:solidFill><a:latin typeface=\"Microsoft YaHei\"/><a:ea typeface=\"Microsoft YaHei\"/></a:rPr><a:t>{text}</a:t></a:r><a:endParaRPr lang=\"zh-CN\"/></a:p></p:txBody></p:sp>";

    static byte[] Presentation(Row[] rows) => Package(zip =>
    {
        int count = (rows.Length + 7) / 8;
        string overrides = Override("ppt/presentation.xml", "presentationml.presentation.main") + Override("ppt/slideMasters/slideMaster1.xml", "presentationml.slideMaster") + Override("ppt/slideLayouts/slideLayout1.xml", "presentationml.slideLayout") + Override("ppt/theme/theme1.xml", "theme") +
            string.Concat(Enumerable.Range(1, count).Select(i => Override($"ppt/slides/slide{i}.xml", "presentationml.slide")));
        Entry(zip, "[Content_Types].xml", Types(overrides));
        Entry(zip, "_rels/.rels", Rels(Rel("rId1", "officeDocument", "ppt/presentation.xml")));
        string ids = string.Concat(Enumerable.Range(1, count).Select(i => $"<p:sldId id=\"{255 + i}\" r:id=\"rId{1 + i}\"/>"));
        Entry(zip, "ppt/presentation.xml", $"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:presentation xmlns:a=\"{Drawing}\" xmlns:r=\"{OfficeRel}\" xmlns:p=\"{PresentationNs}\"><p:sldMasterIdLst><p:sldMasterId id=\"2147483648\" r:id=\"rId1\"/></p:sldMasterIdLst><p:sldIdLst>{ids}</p:sldIdLst><p:sldSz cx=\"12192000\" cy=\"6858000\" type=\"screen16x9\"/><p:notesSz cx=\"6858000\" cy=\"9144000\"/></p:presentation>");
        Entry(zip, "ppt/_rels/presentation.xml.rels", Rels(Rel("rId1", "slideMaster", "slideMasters/slideMaster1.xml") + string.Concat(Enumerable.Range(1, count).Select(i => Rel("rId" + (i + 1).ToString(CultureInfo.InvariantCulture), "slide", $"slides/slide{i}.xml")))));
        const string map = "<p:clrMap bg1=\"lt1\" tx1=\"dk1\" bg2=\"lt2\" tx2=\"dk2\" accent1=\"accent1\" accent2=\"accent2\" accent3=\"accent3\" accent4=\"accent4\" accent5=\"accent5\" accent6=\"accent6\" hlink=\"hlink\" folHlink=\"folHlink\"/>";
        Entry(zip, "ppt/slideMasters/slideMaster1.xml", $"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldMaster xmlns:a=\"{Drawing}\" xmlns:r=\"{OfficeRel}\" xmlns:p=\"{PresentationNs}\"><p:cSld><p:spTree>{EmptyShapes}</p:spTree></p:cSld>{map}<p:sldLayoutIdLst><p:sldLayoutId id=\"2147483649\" r:id=\"rId1\"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>");
        Entry(zip, "ppt/slideMasters/_rels/slideMaster1.xml.rels", Rels(Rel("rId1", "slideLayout", "../slideLayouts/slideLayout1.xml") + Rel("rId2", "theme", "../theme/theme1.xml")));
        Entry(zip, "ppt/slideLayouts/slideLayout1.xml", $"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sldLayout xmlns:a=\"{Drawing}\" xmlns:r=\"{OfficeRel}\" xmlns:p=\"{PresentationNs}\" type=\"blank\" preserve=\"1\"><p:cSld name=\"Blank\"><p:spTree>{EmptyShapes}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>");
        Entry(zip, "ppt/slideLayouts/_rels/slideLayout1.xml.rels", Rels(Rel("rId1", "slideMaster", "../slideMasters/slideMaster1.xml")));
        Entry(zip, "ppt/theme/theme1.xml", Theme());
        for (int page = 0; page < count; page++)
        {
            string content = Shape(2, 360000, "学习素材处理清单", 3000, true) + Shape(3, 920000, $"已授权且实际读取的素材 · 共 {rows.Length.ToString(CultureInfo.InvariantCulture)} 项 · {page + 1}/{count}", 1600) + Shape(4, 1510000, "序号      格式      实际读取字节数      行数", 1900, true);
            int i = 0;
            foreach (var row in rows.Skip(page * 8).Take(8)) content += Shape(5 + i, 2050000 + i++ * 510000, $"{row.NumberText}      {row.Format}      {row.BytesText}      {row.LinesText}", 1900);
            Entry(zip, $"ppt/slides/slide{page + 1}.xml", $"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><p:sld xmlns:a=\"{Drawing}\" xmlns:r=\"{OfficeRel}\" xmlns:p=\"{PresentationNs}\"><p:cSld><p:spTree>{EmptyShapes}{content}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>");
            Entry(zip, $"ppt/slides/_rels/slide{page + 1}.xml.rels", Rels(Rel("rId1", "slideLayout", "../slideLayouts/slideLayout1.xml")));
        }
    });

    static string Theme()
    {
        string colors = string.Concat(new[] { ("dk1", "202C31"), ("lt1", "FFFFFF"), ("dk2", "33454A"), ("lt2", "EAF1F1"), ("accent1", "41818A"), ("accent2", "668F8F"), ("accent3", "879DA1"), ("accent4", "A5B6B8"), ("accent5", "B0C5C0"), ("accent6", "66858A"), ("hlink", "245C78"), ("folHlink", "475F6D") }.Select(c => $"<a:{c.Item1}><a:srgbClr val=\"{c.Item2}\"/></a:{c.Item1}>"));
        string fonts = "<a:latin typeface=\"Microsoft YaHei\"/><a:ea typeface=\"Microsoft YaHei\"/><a:cs typeface=\"Arial\"/>";
        const string fill = "<a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill>";
        const string line = "<a:ln w=\"9525\"><a:solidFill><a:schemeClr val=\"phClr\"/></a:solidFill><a:prstDash val=\"solid\"/></a:ln>";
        const string effect = "<a:effectStyle><a:effectLst/></a:effectStyle>";
        return $"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><a:theme xmlns:a=\"{Drawing}\" name=\"DULI\"><a:themeElements><a:clrScheme name=\"DULI\">{colors}</a:clrScheme><a:fontScheme name=\"DULI\"><a:majorFont>{fonts}</a:majorFont><a:minorFont>{fonts}</a:minorFont></a:fontScheme><a:fmtScheme name=\"DULI\"><a:fillStyleLst>{fill}{fill}{fill}</a:fillStyleLst><a:lnStyleLst>{line}{line}{line}</a:lnStyleLst><a:effectStyleLst>{effect}{effect}{effect}</a:effectStyleLst><a:bgFillStyleLst>{fill}{fill}{fill}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>";
    }

    static byte[] Picture(Row[] rows, bool jpeg) => Buffer(stream =>
    {
        if (RasterKnownBudgetBytes > RasterSlotBytes) throw new InvalidDataException("MIXED_OUTPUT_RASTER_BUDGET");
        int height = RasterTop + rows.Length * RasterLineHeight + RasterBottom;
        var visual = new DrawingVisual();
        using (var drawing = visual.RenderOpen())
        {
            drawing.DrawRectangle(Brushes.White, null, new Rect(0, 0, RasterWidth, height));
            var ink = new SolidColorBrush(Color.FromRgb(30, 43, 47));
            var quiet = new SolidColorBrush(Color.FromRgb(83, 102, 106));
            var accent = new SolidColorBrush(Color.FromRgb(49, 111, 119));
            void Print(string value, double x, double y, double size, Brush color, bool bold = false)
            {
                var face = new Typeface(new FontFamily("Microsoft YaHei"), FontStyles.Normal, bold ? FontWeights.Bold : FontWeights.Normal, FontStretches.Normal);
                drawing.DrawText(new FormattedText(value, CultureInfo.GetCultureInfo("zh-CN"), FlowDirection.LeftToRight, face, size, color, 1), new Point(x, y));
            }
            drawing.DrawRectangle(accent, null, new Rect(18, 17, 4, 30));
            Print("学习素材处理清单", 31, 16, 24, ink, true);
            Print("仅统计本次已授权且实际读取的素材；不包含素材原文。", 18, 54, 12, quiet);
            Print("素材数量：" + rows.Length.ToString(CultureInfo.InvariantCulture), 18, 75, 12, quiet);
            drawing.DrawRectangle(new SolidColorBrush(Color.FromRgb(232, 240, 240)), null, new Rect(18, 99, 484, 19));
            Print("序号", 21, 101, 12, ink, true); Print("格式", 67, 101, 12, ink, true); Print("实际读取字节数", 150, 101, 12, ink, true); Print("行数", 340, 101, 12, ink, true);
            for (int i = 0; i < rows.Length; i++)
            {
                double y = RasterTop + i * RasterLineHeight;
                Print(rows[i].NumberText, 21, y, 12, ink); Print(rows[i].Format, 67, y, 12, ink);
                Print(rows[i].BytesText, 150, y, 12, ink); Print(rows[i].LinesText, 340, y, 12, ink);
                drawing.DrawLine(new Pen(new SolidColorBrush(Color.FromRgb(226, 233, 234)), 1), new Point(18, y + 16), new Point(502, y + 16));
            }
        }
        var bitmap = new RenderTargetBitmap(RasterWidth, height, 96, 96, PixelFormats.Pbgra32);
        try
        {
            bitmap.Render(visual);
            BitmapEncoder encoder = jpeg ? new JpegBitmapEncoder { QualityLevel = 80 } : new PngBitmapEncoder();
            encoder.Frames.Add(BitmapFrame.Create(bitmap));
            encoder.Save(stream);
        }
        finally { ClearBitmap(bitmap); }
        // WPF's hidden render/encoder allocations are framework-owned and not zeroable here.
    });

    static void ClearBitmap(RenderTargetBitmap bitmap) => bitmap.Clear();

    static byte[] Pdf(Row[] rows)
    {
        byte[] image = Picture(rows, true);
        try
        {
            return Buffer(stream =>
            {
                void Write(string s) { byte[] data = Encoding.ASCII.GetBytes(s); try { stream.Write(data); } finally { CryptographicOperations.ZeroMemory(data); } }
                int height = RasterTop + rows.Length * RasterLineHeight + RasterBottom;
                double imageHeight = 540.0 * height / RasterWidth;
                string dimensions = imageHeight.ToString("0.###", CultureInfo.InvariantCulture);
                string top = (756 - imageHeight).ToString("0.###", CultureInfo.InvariantCulture);
                string commands = $"q\n540 0 0 {dimensions} 36 {top} cm\n/Im0 Do\nQ\n";
                long[] offsets = new long[6];
                Write("%PDF-1.4\n% DULI\n");
                void Object(int number, string text) { offsets[number] = stream.Position; Write(number.ToString(CultureInfo.InvariantCulture) + " 0 obj\n" + text + "\nendobj\n"); }
                Object(1, "<< /Type /Catalog /Pages 2 0 R >>");
                Object(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
                Object(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>");
                offsets[4] = stream.Position;
                Write($"4 0 obj\n<< /Type /XObject /Subtype /Image /Width {RasterWidth} /Height {height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length {image.Length} >>\nstream\n");
                stream.Write(image); Write("\nendstream\nendobj\n");
                Object(5, $"<< /Length {Encoding.ASCII.GetByteCount(commands)} >>\nstream\n{commands}endstream");
                long xref = stream.Position;
                Write("xref\n0 6\n0000000000 65535 f \n");
                foreach (long offset in offsets.Skip(1)) Write(offset.ToString("D10", CultureInfo.InvariantCulture) + " 00000 n \n");
                Write($"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{xref.ToString(CultureInfo.InvariantCulture)}\n%%EOF\n");
            });
        }
        finally { CryptographicOperations.ZeroMemory(image); }
    }
}
