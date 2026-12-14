using System.IO;
using System.Text;
using System.Xml;
using System.Windows;
using System.Windows.Documents;
using System.Windows.Controls;
using System.Windows.Media;

sealed partial class Runtime
{
    sealed record SheetCell(string Address,string Value,string Formula,int Style);
    sealed record CellStyle(bool Bold,string? Foreground,string? Background);
    void PrepareSheets()
    {
        var targets=new Dictionary<string,string>();using(var reader=archive!.Xml("xl/_rels/workbook.xml.rels",256*1024)){while(reader.Read())if(reader.NodeType==XmlNodeType.Element&&reader.LocalName=="Relationship"){var id=reader.GetAttribute("Id");var target=reader.GetAttribute("Target");if(id!=null&&target!=null)targets[id]=SafeArchive.ResolvePart("xl/workbook.xml",target);}}
        using var book=archive.Xml("xl/workbook.xml",512*1024);int count=0;
        while(book.Read())if(book.NodeType==XmlNodeType.Element&&book.LocalName=="sheet"){
            if(++count>128)throw new InvalidDataException("SHEET_LIMIT");var state=book.GetAttribute("state")??"visible";if(state!="visible")continue;
            var name=book.GetAttribute("name")??"工作表";var id=book.GetAttribute("id","http://schemas.openxmlformats.org/officeDocument/2006/relationships");
            if(name.Length>128||id==null||!targets.TryGetValue(id,out var target)||!target.StartsWith("xl/worksheets/"))throw new InvalidDataException("SHEET_REFERENCE");parts.Items.Add(new PartChoice(target,name));
        }
    }
    async Task ShowSheet(string path)
    {
        var cells=await Task.Run(()=>ReadSheetCells(path,currentPage));var styles=await Task.Run(ReadCellStyles);Alive();textPreview.Inlines.Clear();
        var coordinates=cells.Select(cell=>System.Text.RegularExpressions.Regex.Match(cell.Address,@"^([A-Z]{1,3})([1-9][0-9]{0,6})$")).ToArray();if(coordinates.Any(match=>!match.Success))throw new InvalidDataException("CELL_ADDRESS");
        var columns=coordinates.Select(match=>match.Groups[1].Value).Distinct().OrderBy(value=>value.Length).ThenBy(value=>value,StringComparer.Ordinal).ToArray();var rows=coordinates.Select(match=>int.Parse(match.Groups[2].Value)).Distinct().Order().ToArray();
        foreach(var _ in columns)sheetGrid.ColumnDefinitions.Add(new ColumnDefinition{Width=new GridLength(210)});foreach(var _ in rows)sheetGrid.RowDefinitions.Add(new RowDefinition{Height=GridLength.Auto});
        for(int index=0;index<cells.Count;index++){var cell=cells[index];styles.TryGetValue(cell.Style,out var style);var line=cell.Address+"\n"+(cell.Formula.Length>0?"="+cell.Formula+"\n"+(cell.Value.Length>0?"缓存值: "+cell.Value:"未缓存 · 公式不执行"):cell.Value);
            var label=new ProtectedText{Text=line,TextWrapping=TextWrapping.Wrap,Margin=new Thickness(8),Foreground=Brushes.WhiteSmoke,FontWeight=style?.Bold==true?FontWeights.Bold:FontWeights.Normal};
            if(style?.Foreground!=null)label.Foreground=ColorBrush(style.Foreground=="000000"&&style.Background==null?"EDF2F4":style.Foreground);
            var border=new Border{Child=label,BorderThickness=new Thickness(.5),BorderBrush=new SolidColorBrush(Color.FromRgb(67,88,96)),Background=style?.Background!=null?ColorBrush(style.Background):new SolidColorBrush(Color.FromRgb(25,36,42))};
            Grid.SetColumn(border,Array.IndexOf(columns,coordinates[index].Groups[1].Value));Grid.SetRow(border,Array.IndexOf(rows,int.Parse(coordinates[index].Groups[2].Value)));sheetGrid.Children.Add(border);
        }
        if(cells.Count==0){textPreview.Visibility=Visibility.Visible;textPreview.Text="已到当前工作表末尾。";}
        Program.Record(config.Log,"STRUCTURED_PAGE",new{format=Format,page=currentPage,cells=cells.Count,formulas=cells.Count(cell=>cell.Formula.Length>0),styled=cells.Count(cell=>cell.Style!=0),readOnly=true});
    }
    static SolidColorBrush ColorBrush(string hex)=>new(Color.FromRgb(Convert.ToByte(hex[..2],16),Convert.ToByte(hex.Substring(2,2),16),Convert.ToByte(hex.Substring(4,2),16)));
    List<SheetCell> ReadSheetCells(string path,int page)
    {
        using var reader=archive!.Xml(path);var result=new List<SheetCell>();int seen=0,total=0;
        while(reader.Read())if(reader.NodeType==XmlNodeType.Element&&reader.LocalName=="c"){
            Alive();var address=reader.GetAttribute("r")??"";var kind=reader.GetAttribute("t");int style=int.TryParse(reader.GetAttribute("s"),out var number)?number:0;
            if(address.Length>32||style<0||style>4096)throw new InvalidDataException("CELL_METADATA_LIMIT");
            if(seen++<page*80){using var skipped=reader.ReadSubtree();while(skipped.Read()){}continue;}
            using var cell=reader.ReadSubtree();string value="",formula="";
            while(cell.Read())if(cell.NodeType==XmlNodeType.Element&&cell.LocalName is "v" or "t" or "f"){
                var name=cell.LocalName;var text=SmallElementText(cell);if(name=="f")formula=text;else{if(value.Length+text.Length>2048||total+address.Length+value.Length+text.Length+formula.Length+32>8192)throw new InvalidDataException("CELL_TEXT_LIMIT");value+=text;}
            }
            if(kind=="s"&&int.TryParse(value,out var index))value=SharedString(index);
            total+=address.Length+value.Length+formula.Length+32;if(total>8192)throw new InvalidDataException("CELL_PAGE_LIMIT");result.Add(new(address,value,formula,style));if(result.Count>=80)break;
        }
        return result;
    }
    static string SmallElementText(XmlReader reader)
    {
        var result=new StringBuilder();var chars=new char[256];using var subtree=reader.ReadSubtree();while(subtree.Read())if(subtree.NodeType is XmlNodeType.Text or XmlNodeType.CDATA){int count;while((count=subtree.ReadValueChunk(chars,0,chars.Length))>0){if(result.Length+count>2048)throw new InvalidDataException("CELL_TEXT_LIMIT");result.Append(chars,0,count);}}Array.Clear(chars);return result.ToString();
    }
    Dictionary<int,CellStyle> ReadCellStyles()
    {
        var result=new Dictionary<int,CellStyle>();if(archive!.Zip.GetEntry("xl/styles.xml")==null)return result;
        var fonts=new List<(bool bold,string? color)>();var fills=new List<string?>();bool bold=false;string? fontColor=null,fillColor=null;int xfsDepth=-1,index=0;
        using var reader=archive.Xml("xl/styles.xml",2*1024*1024);
        static string? Rgb(XmlReader r){var text=r.GetAttribute("rgb");if(text==null)return null;if(text.Length==8)text=text[2..];return System.Text.RegularExpressions.Regex.IsMatch(text,"^[a-fA-F0-9]{6}$")?text.ToUpperInvariant():null;}
        while(reader.Read()){
            Alive();if(reader.NodeType==XmlNodeType.Element){if(reader.LocalName=="font"){bold=false;fontColor=null;}if(reader.LocalName=="b")bold=reader.GetAttribute("val")!="0";if(reader.LocalName=="color")fontColor=Rgb(reader);if(reader.LocalName=="fill")fillColor=null;if(reader.LocalName=="fgColor")fillColor=Rgb(reader);if(reader.LocalName=="cellXfs")xfsDepth=reader.Depth;
                if(reader.LocalName=="xf"&&xfsDepth>=0&&reader.Depth==xfsDepth+1){if(index>=256)throw new InvalidDataException("CELL_STYLE_LIMIT");int font=int.TryParse(reader.GetAttribute("fontId"),out var f)?f:0,fill=int.TryParse(reader.GetAttribute("fillId"),out var g)?g:0;var spec=font>=0&&font<fonts.Count?fonts[font]:default;result[index++]=new(spec.bold,spec.color,fill>=0&&fill<fills.Count?fills[fill]:null);}
            }else if(reader.NodeType==XmlNodeType.EndElement){if(reader.LocalName=="font"){if(fonts.Count>=128)throw new InvalidDataException("FONT_LIMIT");fonts.Add((bold,fontColor));}if(reader.LocalName=="fill"){if(fills.Count>=128)throw new InvalidDataException("FILL_LIMIT");fills.Add(fillColor);}if(reader.LocalName=="cellXfs")xfsDepth=-1;}
        }
        return result;
    }
}
