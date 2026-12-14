using System.IO;
using System.IO.Compression;
using System.Text;
using System.Xml;

sealed class SafeArchive : IDisposable
{
    public ZipArchive Zip { get; }
    public IReadOnlyList<ZipArchiveEntry> Entries => Zip.Entries;
    public SafeArchive(Stream input, bool office)
    {
        ValidateDirectory(input, office);
        input.Position = 0; Zip = new ZipArchive(input, ZipArchiveMode.Read, true);
        if (Zip.Entries.Count > 512) throw new InvalidDataException("ZIP_FILE_COUNT");
        long total = 0;int nameCharacters=0; var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var entry in Zip.Entries)
        {
            ValidateName(entry.FullName);
            ValidateName(entry.FullName.Normalize(NormalizationForm.FormKC));
            if((nameCharacters+=entry.FullName.Length)>16384)throw new InvalidDataException("ZIP_NAME_BUDGET");
            if (!names.Add(entry.FullName.Normalize(NormalizationForm.FormKC))) throw new InvalidDataException("ZIP_DUPLICATE_PATH");
            var type = (entry.ExternalAttributes >> 16) & 0xf000;
            if (type == 0xa000 || type != 0 && type != 0x8000 && type != 0x4000) throw new InvalidDataException("ZIP_LINK");
            if (entry.Length < 0 || entry.Length > 64L * 1024 * 1024 || (total += entry.Length) > 128L * 1024 * 1024) throw new InvalidDataException("ZIP_EXPANSION_LIMIT");
            if (entry.Length > 1024 * 1024 && entry.Length > Math.Max(1, entry.CompressedLength) * (office ? 1000 : 200)) throw new InvalidDataException("ZIP_RATIO");
            var ext = Path.GetExtension(entry.FullName).ToLowerInvariant();
            bool printer=office&&System.Text.RegularExpressions.Regex.IsMatch(entry.FullName,@"^(ppt|word|xl)/printerSettings/printerSettings\d+\.bin$")&&entry.Length<=65536;
            if (new[] { ".exe", ".dll", ".js", ".ps1", ".bat", ".cmd", ".com", ".scr", ".msi", ".vbs", ".lnk", ".url" }.Contains(ext)||ext==".bin"&&!printer) throw new InvalidDataException("ZIP_EXECUTABLE");
            if (!office && new[] { ".zip", ".7z", ".rar", ".docx", ".pptx", ".xlsx" }.Contains(ext)) throw new InvalidDataException("ZIP_NESTED_ARCHIVE");
            if (office && entry.FullName.Contains("externalLinks/", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("OFFICE_EXTERNAL_LINK");
        }
        if (office)
        {
            if (Zip.GetEntry("[Content_Types].xml") == null || Zip.GetEntry("_rels/.rels") == null) throw new InvalidDataException("OFFICE_STRUCTURE");
            foreach (var entry in Zip.Entries.Where(e => e.FullName.EndsWith(".rels", StringComparison.OrdinalIgnoreCase)))
            {
                using var reader = Xml(entry.FullName, 256 * 1024);
                while (reader.Read()) if (reader.NodeType == XmlNodeType.Element && reader.LocalName == "Relationship"){
                    if(reader.GetAttribute("TargetMode")=="External")throw new InvalidDataException("OFFICE_EXTERNAL_LINK");
                    var target=reader.GetAttribute("Target");if(target!=null){var part=entry.FullName.Replace("/_rels/","/");part=part=="_rels/.rels"?"":part[..^5];_ = ResolvePart(part,target);}
                }
            }
        }
    }
    public static void ValidateName(string name)
    {
        if (name.Length < 1 || Encoding.UTF8.GetByteCount(name) > 240 || name.Any(c => c < 32) || name.Contains('\\') || name.Contains(':') || name.StartsWith('/') || Path.IsPathRooted(name)) throw new InvalidDataException("ZIP_PATH_TRAVERSAL");
        var pieces = name.TrimEnd('/').Split('/');
        if (pieces.Length > 12) throw new InvalidDataException("ZIP_DEPTH");
        foreach (var part in pieces) if (part.Length == 0 || part is "." or ".." || part.EndsWith('.') || part.EndsWith(' ') || System.Text.RegularExpressions.Regex.IsMatch(part, "^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\\.|$)", System.Text.RegularExpressions.RegexOptions.IgnoreCase)) throw new InvalidDataException("ZIP_PATH_TRAVERSAL");
    }
    public static string ResolvePart(string source,string target)
    {
        if(target.Contains('\\')||target.Contains(':')||target.Contains('#')||target.Contains('?'))throw new InvalidDataException("OFFICE_PART_URI");
        target=Uri.UnescapeDataString(target);var parts=target.StartsWith('/')?new List<string>():source.Split('/').SkipLast(1).Where(part=>part.Length>0).ToList();
        foreach(var part in target.Split('/')){if(part.Length==0||part==".")continue;if(part==".."){if(parts.Count==0)throw new InvalidDataException("OFFICE_PART_TRAVERSAL");parts.RemoveAt(parts.Count-1);}else parts.Add(part);}
        var result=string.Join('/',parts);ValidateName(result);return result;
    }
    static void ValidateDirectory(Stream input, bool office)
    {
        if (!input.CanSeek || input.Length < 22 || input.Length > ProtectedBundle.MaxBytes) throw new InvalidDataException("ZIP_LIMIT");
        var tail = new byte[(int)Math.Min(65557, input.Length)]; input.Position = input.Length - tail.Length; input.ReadExactly(tail);
        int found = -1; for (int i = tail.Length - 22; i >= 0; i--) if (BitConverter.ToUInt32(tail, i) == 0x06054b50 && i + 22 + BitConverter.ToUInt16(tail, i + 20) == tail.Length) { found = i; break; }
        if (found < 0 || BitConverter.ToUInt16(tail, found + 4) != 0 || BitConverter.ToUInt16(tail, found + 6) != 0) throw new InvalidDataException("ZIP_DIRECTORY");
        int count = BitConverter.ToUInt16(tail, found + 10); long size = BitConverter.ToUInt32(tail, found + 12), offset = BitConverter.ToUInt32(tail, found + 16);
        if (count < 1 || count > 512 || count != BitConverter.ToUInt16(tail, found + 8) || size > 128 * 1024 || offset + size != input.Length - tail.Length + found) throw new InvalidDataException("ZIP_DIRECTORY_LIMIT");
        var ranges = new List<(long start, long end)>(); var central = new byte[46]; input.Position = offset;
        for (int n = 0; n < count; n++)
        {
            input.ReadExactly(central); if (BitConverter.ToUInt32(central) != 0x02014b50) throw new InvalidDataException("ZIP_DIRECTORY");
            int flags = BitConverter.ToUInt16(central, 8), method = BitConverter.ToUInt16(central, 10), nameLength = BitConverter.ToUInt16(central, 28), extra = BitConverter.ToUInt16(central, 30), comment = BitConverter.ToUInt16(central, 32);
            if ((flags & 1) != 0 || method != 0 && method != 8 || nameLength < 1 || nameLength > 512 || extra > 4096 || comment > 1024) throw new InvalidDataException("ZIP_UNSUPPORTED");
            var name = new byte[nameLength]; input.ReadExactly(name); var saved = input.Position + extra + comment;
            long localOffset = BitConverter.ToUInt32(central, 42), compressed = BitConverter.ToUInt32(central, 20); input.Position = localOffset; var local = new byte[30]; input.ReadExactly(local);
            if (BitConverter.ToUInt32(local) != 0x04034b50 || BitConverter.ToUInt16(local, 6) != flags || BitConverter.ToUInt16(local, 8) != method || BitConverter.ToUInt16(local, 26) != nameLength) throw new InvalidDataException("ZIP_LOCAL_HEADER");
            var localName = new byte[nameLength]; input.ReadExactly(localName); if (!localName.AsSpan().SequenceEqual(name)) throw new InvalidDataException("ZIP_NAME_MISMATCH");
            long end = localOffset + 30 + nameLength + BitConverter.ToUInt16(local, 28) + compressed;
            if((flags&8)==0){if(BitConverter.ToUInt32(local,14)!=BitConverter.ToUInt32(central,16)||BitConverter.ToUInt32(local,18)!=compressed||BitConverter.ToUInt32(local,22)!=BitConverter.ToUInt32(central,24))throw new InvalidDataException("ZIP_LOCAL_METADATA");}
            else{input.Position=end;var descriptor=new byte[16];input.ReadExactly(descriptor.AsSpan(0,12));int first=BitConverter.ToUInt32(descriptor)==0x08074b50?4:0;if(first==4)input.ReadExactly(descriptor.AsSpan(12,4));if(BitConverter.ToUInt32(descriptor,first)!=BitConverter.ToUInt32(central,16)||BitConverter.ToUInt32(descriptor,first+4)!=compressed||BitConverter.ToUInt32(descriptor,first+8)!=BitConverter.ToUInt32(central,24))throw new InvalidDataException("ZIP_DESCRIPTOR");end+=12+first;}
            if (end > offset || localOffset < 0) throw new InvalidDataException("ZIP_LOCAL_RANGE"); ranges.Add((localOffset, end)); input.Position = saved;
            if (input.Position > offset + size) throw new InvalidDataException("ZIP_DIRECTORY");
        }
        if (input.Position != offset + size) throw new InvalidDataException("ZIP_DIRECTORY");
        var ordered = ranges.OrderBy(x => x.start).ToArray(); for (int i = 1; i < ordered.Length; i++) if (ordered[i].start < ordered[i - 1].end) throw new InvalidDataException("ZIP_OVERLAP");
        input.Position = 0;
    }
    public XmlReader Xml(string path, long maxCharacters = 64L * 1024 * 1024)
    {
        var entry = Zip.GetEntry(path) ?? throw new InvalidDataException("OFFICE_PART_MISSING");
        return new BoundedXmlReader(XmlReader.Create(new XmlLexicalLimitStream(entry.Open()), new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null, NameTable=new BoundedNameTable(),MaxCharactersInDocument = maxCharacters, MaxCharactersFromEntities = 0, CloseInput = true, IgnoreComments = true, IgnoreProcessingInstructions = true }));
    }
    public Stream OpenImage(string name)
    {
        var entry = Zip.GetEntry(name) ?? throw new InvalidDataException("OFFICE_PART_MISSING");
        if (entry.Length > 16 * 1024 * 1024) throw new InvalidDataException("IMAGE_LIMIT");
        return new ReopenEntryStream(entry);
    }
    public void VerifyEntries(Action alive,bool directoryOnly)
    {
        var buffer=new byte[8192];try{foreach(var entry in Entries){alive();if(entry.FullName.EndsWith('/'))continue;using var input=entry.Open();long total=0;uint crc=0xffffffff;bool first=true;
            for(;;){int read=input.Read(buffer,0,buffer.Length);if(read==0)break;total+=read;if(total>entry.Length||total>64L*1024*1024)throw new InvalidDataException("ZIP_EXPANSION_MISMATCH");
                if(first&&directoryOnly){first=false;if(read>=4&&buffer[0]==80&&buffer[1]==75||read>=2&&buffer[0]==77&&buffer[1]==90||read>=4&&buffer[0]==127&&buffer[1]==69&&buffer[2]==76&&buffer[3]==70||read>=2&&buffer[0]==35&&buffer[1]==33)throw new InvalidDataException("ZIP_UNSAFE_MEMBER");}
                for(int i=0;i<read;i++){crc^=buffer[i];for(int bit=0;bit<8;bit++)crc=(crc&1)!=0?(crc>>1)^0xedb88320:crc>>1;}alive();
            }
            if(total!=entry.Length||~crc!=entry.Crc32)throw new InvalidDataException("ZIP_CRC_MISMATCH");
        }}finally{System.Security.Cryptography.CryptographicOperations.ZeroMemory(buffer);}
    }
    public void ValidateOfficeType(string format)
    {
        string part=format switch{"docx"=>"word/document.xml","pptx"=>"ppt/presentation.xml","xlsx"=>"xl/workbook.xml",_=>throw new InvalidDataException("OFFICE_FORMAT")};
        string expected=format switch{"docx"=>"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml","pptx"=>"application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",_=>"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"};
        bool content=false,relationship=false;using(var reader=Xml("[Content_Types].xml",512*1024)){while(reader.Read())if(reader.NodeType==XmlNodeType.Element&&reader.LocalName=="Override"&&reader.GetAttribute("PartName")=="/"+part&&reader.GetAttribute("ContentType")==expected)content=true;}
        using(var reader=Xml("_rels/.rels",256*1024)){while(reader.Read())if(reader.NodeType==XmlNodeType.Element&&reader.LocalName=="Relationship"&&reader.GetAttribute("Type")?.EndsWith("/officeDocument")==true&&reader.GetAttribute("Target")?.TrimStart('/')==part)relationship=true;}
        if(!content||!relationship)throw new InvalidDataException("OFFICE_MIME_MISMATCH");
    }
    public void Dispose() => Zip.Dispose();
}

// Limits tag and attribute tokens before the XML parser allocates their strings.
sealed class XmlLexicalLimitStream(Stream input) : Stream
{
    bool tag;byte quote;int token,attribute;
    public override bool CanRead=>true;public override bool CanSeek=>false;public override bool CanWrite=>false;public override long Length=>throw new NotSupportedException();public override long Position{get=>throw new NotSupportedException();set=>throw new NotSupportedException();}
    public override int Read(byte[] buffer,int offset,int count){int read=input.Read(buffer,offset,Math.Min(count,4096));for(int i=offset;i<offset+read;i++){byte b=buffer[i];if(b==0)throw new InvalidDataException("XML_ENCODING_UNSUPPORTED");if(!tag){if(b==60){tag=true;token=0;quote=0;}}else{if(++token>8192)throw new InvalidDataException("XML_TAG_LIMIT");if(quote!=0){if(b==quote)quote=0;else if(++attribute>512)throw new InvalidDataException("XML_ATTRIBUTE_LIMIT");}else if(b==34||b==39){quote=b;attribute=0;}else if(b==62)tag=false;}}return read;}
    public override void Flush(){}public override long Seek(long offset,SeekOrigin origin)=>throw new NotSupportedException();public override void SetLength(long length)=>throw new NotSupportedException();public override void Write(byte[] buffer,int offset,int count)=>throw new NotSupportedException();protected override void Dispose(bool disposing){input.Dispose();base.Dispose(disposing);}
}

sealed class ReopenEntryStream(ZipArchiveEntry entry) : Stream
{
    Stream current = entry.Open(); long position, work; readonly byte[] scratch = new byte[8192];
    public override bool CanRead => true; public override bool CanSeek => true; public override bool CanWrite => false; public override long Length => entry.Length;
    public override long Position { get => position; set => Seek(value, SeekOrigin.Begin); }
    public override int Read(byte[] buffer, int offset, int count) { int read = current.Read(buffer, offset, Math.Min(count, 65536)); position += read; work += read; if (work > 128L * 1024 * 1024 || position > Length) throw new InvalidDataException("OFFICE_DECOMPRESSION_LIMIT"); return read; }
    public override long Seek(long offset, SeekOrigin origin) { long target = origin switch { SeekOrigin.Begin => offset, SeekOrigin.Current => position + offset, SeekOrigin.End => Length + offset, _ => -1 }; if (target < 0 || target > Length) throw new IOException("SEEK_LIMIT"); if (target < position) { current.Dispose(); current = entry.Open(); position = 0; } while (position < target) if (Read(scratch, 0, (int)Math.Min(scratch.Length, target - position)) == 0) throw new EndOfStreamException(); return position; }
    public override void Flush() { } public override void SetLength(long value) => throw new NotSupportedException(); public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    protected override void Dispose(bool disposing) { current.Dispose(); System.Security.Cryptography.CryptographicOperations.ZeroMemory(scratch); base.Dispose(disposing); }
}
