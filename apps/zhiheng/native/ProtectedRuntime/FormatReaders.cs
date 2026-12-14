using System.IO;
using System.Text;
using System.Xml;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using Windows.Graphics.Imaging;
using System.Runtime.InteropServices.WindowsRuntime;

sealed partial class Runtime
{
    sealed record PartChoice(string Path,string Label){public override string ToString()=>Label;}
    WriteableBitmap? displayBitmap;
    readonly Dictionary<string,int> featureCounts=new();
    readonly HashSet<string> mediaParts=new(StringComparer.Ordinal);
    async Task RenderImage(Stream stream)
    {
        var decoder=await Windows.Graphics.Imaging.BitmapDecoder.CreateAsync(stream.AsRandomAccessStream());
        if(decoder.PixelWidth<1||decoder.PixelHeight<1||(long)decoder.PixelWidth*decoder.PixelHeight>32*1024*1024)throw new InvalidDataException("IMAGE_PIXEL_LIMIT");
        double scale=Math.Min(1,Math.Min(280.0/decoder.PixelWidth,380.0/decoder.PixelHeight));uint width=(uint)Math.Max(1,Math.Floor(decoder.PixelWidth*scale)),height=(uint)Math.Max(1,Math.Floor(decoder.PixelHeight*scale));
        var pixels=new byte[checked((int)(width*height*4))];
        try{
            using(var bitmap=await decoder.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8,BitmapAlphaMode.Premultiplied,new BitmapTransform{ScaledWidth=width,ScaledHeight=height},ExifOrientationMode.IgnoreExifOrientation,ColorManagementMode.DoNotColorManage))bitmap.CopyToBuffer(pixels.AsBuffer());
            Alive();displayBitmap??=new WriteableBitmap(280,380,96,96,PixelFormats.Pbgra32,null);
            var clear=new byte[280*380*4];try{displayBitmap.WritePixels(new Int32Rect(0,0,280,380),clear,280*4,0);}finally{System.Security.Cryptography.CryptographicOperations.ZeroMemory(clear);}
            displayBitmap.WritePixels(new Int32Rect(0,0,(int)width,(int)height),pixels,(int)width*4,0);image.Source=displayBitmap;
            Program.Record(config.Log,"IMAGE_DECODED",new{format=Format,width,height,thumbnailInMemoryOnly=true});
        }finally{System.Security.Cryptography.CryptographicOperations.ZeroMemory(pixels);}
    }
    void PrepareParts()
    {
        selecting=true;try{
            parts.Items.Clear();
            if(Format=="docx"){
                parts.Items.Add(new PartChoice("word/document.xml","文档正文 · 分页阅读"));int header=0,footer=0;
                foreach(var item in archive!.Entries.Where(e=>System.Text.RegularExpressions.Regex.IsMatch(e.FullName,@"^word/(header|footer)\d+\.xml$")))parts.Items.Add(new PartChoice(item.FullName,item.FullName.Contains("header")?"页眉 "+(++header):"页脚 "+(++footer)));
            }else if(Format=="pptx"){
                PrepareSlides();
                parts.Items.Add(new PartChoice("媒体资源清单（不播放）","媒体资源清单 · 不播放"));
            }else if(Format=="xlsx"){
                PrepareSheets();
                if(archive!.Zip.GetEntry("xl/styles.xml")!=null)parts.Items.Add(new PartChoice("xl/styles.xml","单元格样式与数字格式"));
            }else parts.Items.Add(new PartChoice("安全目录（不解压、不执行）","安全目录 · 不解压、不执行"));
            int picture=0;if(Format!="zip"){var imageParts=new HashSet<string>();foreach(var choice in parts.Items.OfType<PartChoice>().ToArray())CollectImages(choice.Path,imageParts,0);foreach(var imagePart in imageParts)parts.Items.Add(new PartChoice(imagePart,"插图 "+(++picture)+" · "+Path.GetExtension(imagePart).TrimStart('.').ToUpperInvariant()));}
            Program.Record(config.Log,"IMAGE_PARTS",new{format=Format,images=picture});
            if(parts.Items.Count==0)throw new InvalidDataException("OFFICE_PART_MISSING");parts.SelectedIndex=0;parts.Visibility=Visibility.Visible;
        }finally{selecting=false;}
    }
    async Task ShowArchive()
    {
        var part=(parts.SelectedItem as PartChoice)?.Path??throw new InvalidDataException("OFFICE_PART_MISSING");
        if(new[]{".png",".jpg",".jpeg",".webp"}.Contains(Path.GetExtension(part).ToLowerInvariant())){using var input=archive!.OpenImage(part);await RenderImage(input);Program.Record(config.Log,"PART_RENDERED",new{format=Format,partKind="picture"});return;}
        string text;
        if(Format=="zip"||part=="媒体资源清单（不播放）"){
            var entries=archive!.Entries.Where(e=>Format=="zip"||mediaParts.Contains(e.FullName)).Skip(currentPage*32).Take(32).ToArray();
            text=(Format=="zip"?"安全隔离目录 · 不执行成员\n":"媒体资源只读清单 · 不播放\n")+string.Join('\n',entries.Select(e=>e.FullName+" · "+e.Length+" bytes"));
            featureCounts["resources"]=entries.Length;
        }else if(Format=="xlsx"&&part.StartsWith("xl/worksheets/")){await ShowSheet(part);Program.Record(config.Log,"PART_RENDERED",new{format=Format,partKind="sheet"});return;}
        else text=await Task.Run(()=>ReadXmlPage(part,currentPage));
        if(text.Length>8192)throw new InvalidDataException("TEXT_PAGE_LIMIT");Alive();textPreview.Visibility=Visibility.Visible;textPreview.Text=text;
        Program.Record(config.Log,"STRUCTURED_PAGE",new{format=Format,page=currentPage,characters=text.Length,features=featureCounts});
        Program.Record(config.Log,"PART_RENDERED",new{format=Format,partKind=part.StartsWith("word/header")?"header":part.StartsWith("word/footer")?"footer":part.Contains("/charts/")?"chart":part.StartsWith("媒体")?"media":"body"});
    }
    IEnumerable<(string Type,string Target,string Id)> Relations(string part)
    {
        var slash=part.LastIndexOf('/');var rel=(slash<0?"":part[..(slash+1)])+"_rels/"+part[(slash+1)..]+".rels";
        if(archive!.Zip.GetEntry(rel)==null)yield break;using var reader=archive.Xml(rel,256*1024);int count=0;
        while(reader.Read())if(reader.NodeType==XmlNodeType.Element&&reader.LocalName=="Relationship"){
            if(++count>128)throw new InvalidDataException("OFFICE_RELATIONSHIP_LIMIT");var type=reader.GetAttribute("Type")??"";var target=reader.GetAttribute("Target")??throw new InvalidDataException("OFFICE_PART_URI");var id=reader.GetAttribute("Id")??"";if(id.Length>64)throw new InvalidDataException("OFFICE_RELATIONSHIP_LIMIT");yield return (type,SafeArchive.ResolvePart(part,target),id);
        }
    }
    void PrepareSlides()
    {
        mediaParts.Clear();var targets=new Dictionary<string,string>();using(var reader=archive!.Xml("ppt/_rels/presentation.xml.rels",256*1024)){while(reader.Read())if(reader.NodeType==XmlNodeType.Element&&reader.LocalName=="Relationship"&&reader.GetAttribute("Type")?.EndsWith("/slide")==true)targets[reader.GetAttribute("Id")!]=SafeArchive.ResolvePart("ppt/presentation.xml",reader.GetAttribute("Target")!);}
        var visible=new List<string>();using(var reader=archive.Xml("ppt/presentation.xml",512*1024)){int number=0;while(reader.Read())if(reader.NodeType==XmlNodeType.Element&&reader.LocalName=="sldId"){
            if(++number>512)throw new InvalidDataException("SLIDE_LIMIT");var id=reader.GetAttribute("id","http://schemas.openxmlformats.org/officeDocument/2006/relationships");if(id==null||!targets.TryGetValue(id,out var target)||!target.StartsWith("ppt/slides/",StringComparison.Ordinal)||target.Count(c=>c=='/')!=2)throw new InvalidDataException("SLIDE_REFERENCE");using var slide=archive.Xml(target);slide.MoveToContent();if(slide.LocalName!="sld"||slide.NamespaceURI!="http://schemas.openxmlformats.org/presentationml/2006/main")throw new InvalidDataException("SLIDE_PART_TYPE");if(slide.GetAttribute("show") is "0" or "false")continue;parts.Items.Add(new PartChoice(target,"幻灯片 "+number));visible.Add(target);
        }}
        int charts=0;var seen=new HashSet<string>();foreach(var part in visible)foreach(var relation in Relations(part)){
            if(relation.Type.EndsWith("/chart")&&seen.Add(relation.Target)){if(!relation.Target.StartsWith("ppt/charts/",StringComparison.Ordinal)||relation.Target.Count(c=>c=='/')!=2)throw new InvalidDataException("CHART_REFERENCE");using var chart=archive.Xml(relation.Target);chart.MoveToContent();if(chart.LocalName!="chartSpace"||chart.NamespaceURI!="http://schemas.openxmlformats.org/drawingml/2006/chart")throw new InvalidDataException("CHART_PART_TYPE");parts.Items.Add(new PartChoice(relation.Target,"图表数据 "+(++charts)));}
            if(relation.Type.EndsWith("/audio")||relation.Type.EndsWith("/video")||relation.Type.EndsWith("/media")){if(!relation.Target.StartsWith("ppt/media/",StringComparison.Ordinal))throw new InvalidDataException("MEDIA_REFERENCE");mediaParts.Add(relation.Target);}
        }
        Program.Record(config.Log,"PRESENTATION_PARTS",new{slides=visible.Count,charts,media=mediaParts.Count});
    }
    void CollectImages(string part,HashSet<string> images,int depth)
    {
        if(depth>2||archive!.Zip.GetEntry(part)==null)return;var used=new HashSet<string>();using(var reader=archive.Xml(part)){while(reader.Read())if(reader.NodeType==XmlNodeType.Element&&(reader.LocalName=="blip"&&reader.NamespaceURI=="http://schemas.openxmlformats.org/drawingml/2006/main"||Format=="xlsx"&&reader.LocalName=="drawing"&&reader.NamespaceURI=="http://schemas.openxmlformats.org/spreadsheetml/2006/main")){
            foreach(var name in new[]{"embed","link","id"}){var id=reader.GetAttribute(name,"http://schemas.openxmlformats.org/officeDocument/2006/relationships");if(id!=null){if(id.Length>64||used.Count>=128)throw new InvalidDataException("OFFICE_RELATIONSHIP_LIMIT");used.Add(id);}}
        }}
        var prefix=Format switch{"docx"=>"word/media/","pptx"=>"ppt/media/","xlsx"=>"xl/media/",_=>""};
        foreach(var relation in Relations(part)){
            if(!used.Contains(relation.Id))continue;
            if(relation.Type.EndsWith("/image")&&relation.Target.StartsWith(prefix,StringComparison.Ordinal)&&new[]{".png",".jpg",".jpeg",".webp"}.Contains(Path.GetExtension(relation.Target).ToLowerInvariant()))images.Add(relation.Target);
            else if(Format=="xlsx"&&relation.Type.EndsWith("/drawing")){if(!relation.Target.StartsWith("xl/drawings/",StringComparison.Ordinal)||relation.Target.Count(c=>c=='/')!=2)throw new InvalidDataException("DRAWING_REFERENCE");using var drawing=archive.Xml(relation.Target);drawing.MoveToContent();if(drawing.LocalName!="wsDr"||drawing.NamespaceURI!="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing")throw new InvalidDataException("DRAWING_PART_TYPE");CollectImages(relation.Target,images,depth+1);}
        }
    }
    string ReadXmlPage(string part,int page)
    {
        featureCounts.Clear();using var reader=archive!.Xml(part);var output=new StringBuilder();var chars=new char[1024];long seen=0,start=(long)page*6000;bool value=false,shared=false;
        void Append(ReadOnlySpan<char> text){for(int i=0;i<text.Length;i++){if(seen++>=start&&output.Length<6000)output.Append(text[i]);}}
        while(reader.Read()){
            Alive();if(reader.Depth>128||reader.AttributeCount>32)throw new InvalidDataException("XML_LIMIT");
            var name=reader.LocalName;
            if(reader.NodeType==XmlNodeType.Element){
                if(new[]{"p","tbl","tr","drawing","blip","c","f","sheet","numFmt"}.Contains(name)){featureCounts[name]=featureCounts.GetValueOrDefault(name)+1;}
                value=name is "t" or "v" or "f" or "formatCode";
                if(name=="f")Append(" [公式，仅显示] ");
                if(name=="c"){shared=reader.GetAttribute("t")=="s";var address=reader.GetAttribute("r")??"";var style=reader.GetAttribute("s")??"0";if(address.Length>32||style.Length>12)throw new InvalidDataException("XML_ATTRIBUTE_LIMIT");Append("["+address+";样式"+style+"] ");}
                if(name is "numFmt" or "xf"){var format=reader.GetAttribute("formatCode")??reader.GetAttribute("numFmtId")??"";if(format.Length>256)throw new InvalidDataException("XML_ATTRIBUTE_LIMIT");Append("样式 "+format+"\n");}
                if(name is "instrText" or "script"){reader.Skip();value=false;}
            }
            if(reader.NodeType is XmlNodeType.Text or XmlNodeType.CDATA && value){int count;while((count=reader.ReadValueChunk(chars,0,chars.Length))>0){if(shared&&int.TryParse(chars.AsSpan(0,count),out var sharedIndex))Append(SharedString(sharedIndex));else Append(chars.AsSpan(0,count));if(output.Length>=6000)break;}}
            if(reader.NodeType==XmlNodeType.EndElement){if(name is "p" or "tr" or "row" or "si"||Format=="pptx"&&part.Contains("/charts/")&&name is "v" or "f")Append("\n");if(name is "tc" or "c")Append("\t");value=false;}
            if(output.Length>=6000)break;
        }
        Array.Clear(chars);return output.ToString();
    }
    string SharedString(int index)
    {
        if(index<0||index>1000000)throw new InvalidDataException("SHARED_STRING_LIMIT");using var reader=archive!.Xml("xl/sharedStrings.xml");int current=-1;var result=new StringBuilder();var chars=new char[512];bool text=false;
        while(reader.Read()){Alive();if(reader.NodeType==XmlNodeType.Element&&reader.LocalName=="si")current++;if(current>index)break;if(current!=index)continue;if(reader.NodeType==XmlNodeType.Element&&reader.LocalName=="t")text=true;if(reader.NodeType==XmlNodeType.EndElement)text=false;if(reader.NodeType==XmlNodeType.Text&&text){int count;while((count=reader.ReadValueChunk(chars,0,chars.Length))>0){if(result.Length+count>2048)throw new InvalidDataException("CELL_TEXT_LIMIT");result.Append(chars,0,count);}}}Array.Clear(chars);return result.ToString();
    }
    async Task ShowText()
    {
        var text=await Task.Run(()=>{content!.Position=0;using var reader=new StreamReader(content,new UTF8Encoding(false,true),true,4096,true);var block=new char[1024];long skip=(long)currentPage*6000;while(skip>0){Alive();int count=reader.Read(block,0,(int)Math.Min(block.Length,skip));if(count==0)return "已到资料末尾。";skip-=count;}var output=new StringBuilder();while(output.Length<6000){Alive();int count=reader.Read(block,0,Math.Min(block.Length,6000-output.Length));if(count==0)break;if(block.AsSpan(0,count).Contains('\0'))throw new InvalidDataException("TEXT_BINARY_REJECTED");output.Append(block,0,count);}Array.Clear(block);return output.ToString();});
        Alive();textPreview.Visibility=Visibility.Visible;textPreview.Text=text;Program.Record(config.Log,"TEXT_PAGE",new{format=Format,page=currentPage,characters=text.Length,executable=false});
    }
}
