using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Automation.Peers;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using Microsoft.Win32;
using Windows.Data.Pdf;
using Windows.Storage.Streams;

record CryptoChunk(int index,string slot,int length,string nonce,string tag,string hash);
record CryptoManifest(string protocol,string protection,string delivery,string version,string realm,string representation,string keyRecord,CryptoChunk[] chunks);
sealed class ProtectedText : TextBlock { protected override AutomationPeer OnCreateAutomationPeer()=>new FrameworkElementAutomationPeer(this); }

sealed partial class Runtime
{
    readonly SemaphoreSlim releaseGate=new(1,1);
    Task<CngKey>? nextRecipient;
    async Task<CngKey> TakeRecipient(){var pending=nextRecipient??Task.Run(NewRsa);nextRecipient=null;var key=await pending.ConfigureAwait(false);if(frozen){key.Dispose();throw new InvalidOperationException("SESSION_FROZEN");}nextRecipient=Task.Run(NewRsa);return key;}
    readonly ProtectedText textPreview=new(){Foreground=Brushes.WhiteSmoke,FontSize=15,TextWrapping=TextWrapping.Wrap,Margin=new Thickness(18),FontFamily=new FontFamily("Segoe UI")};
    readonly ComboBox parts=new(){Margin=new Thickness(8),MinWidth=240};
    readonly StackPanel contentPanel=new();
    readonly Grid sheetGrid=new(){Margin=new Thickness(12)};
    readonly StackPanel pdfTools=new(){Orientation=Orientation.Horizontal,Visibility=Visibility.Collapsed};
    ProtectedBundle? bundle;
    Stream? content;
    SafeArchive? archive;
    bool selecting;
    bool pdfZoom;int pdfRegion;
    readonly SemaphoreSlim renderingGate=new(1,1);
    string Format=>container["representation"]!.GetValue<string>();
    void SetupContent(DockPanel panel)
    {
        DockPanel.SetDock(parts,Dock.Top);panel.Children.Add(parts);parts.Visibility=Visibility.Collapsed;
        var zoom=new Button{Content="PDF 局部放大",Margin=new Thickness(8)};var region=new Button{Content="下一局部",Margin=new Thickness(8)};
        pdfTools.Children.Add(zoom);pdfTools.Children.Add(region);DockPanel.SetDock(pdfTools,Dock.Top);panel.Children.Add(pdfTools);
        zoom.Click+=async(_,_)=>{if(frozen||document==null)return;try{pdfZoom=!pdfZoom;pdfRegion=0;using(var renewal=await Release(0,"HEARTBEAT")){}await ShowCurrent();}catch(Exception error){Freeze(ErrorCode(error));}};
        region.Click+=async(_,_)=>{if(frozen||document==null||!pdfZoom)return;try{pdfRegion=(pdfRegion+1)%4;using(var renewal=await Release(0,"HEARTBEAT")){}await ShowCurrent();}catch(Exception error){Freeze(ErrorCode(error));}};
        contentPanel.Children.Add(image);contentPanel.Children.Add(textPreview);contentPanel.Children.Add(sheetGrid);
        textPreview.MaxWidth=840;window.SizeChanged+=(_,_)=>textPreview.MaxWidth=Math.Max(280,window.ActualWidth-70);
        panel.Children.Add(new ScrollViewer{Content=contentPanel,VerticalScrollBarVisibility=ScrollBarVisibility.Auto,HorizontalScrollBarVisibility=ScrollBarVisibility.Auto});
        parts.SelectionChanged+=async(_,_)=>{if(selecting||frozen)return;try{currentPage=0;await ShowCurrent();}catch(Exception error){Freeze(ErrorCode(error));}};
    }
    void Alive(){if(frozen||stopped.IsCancellationRequested||guard!=null&&Stopwatch.GetTimestamp()>=Interlocked.Read(ref deadline))throw new InvalidOperationException("SESSION_FROZEN");}
    CryptoManifest Manifest()=>new(container["protocol"]!.GetValue<string>(),"PROTECTED",container["delivery"]!.GetValue<string>(),container["version"]!.GetValue<string>(),container["realm"]!.GetValue<string>(),Format,container["keyRecord"]!.GetValue<string>(),container["chunks"]!.AsArray().Select(c=>new CryptoChunk(c!["index"]!.GetValue<int>(),c["slot"]!.GetValue<string>(),c["length"]!.GetValue<int>(),c["nonce"]!.GetValue<string>(),c["tag"]!.GetValue<string>(),c["hash"]!.GetValue<string>())).ToArray());
    async Task OpenProtectedAsset()
    {
        if(config.Mode=="import")await EncryptStream();
        else if(config.Mode=="view"){
            bundle=new ProtectedBundle(config.File);container=bundle.Header;VerifySeal();StartGuard();_=Task.Run(Heartbeat);
            content=new AuthenticatedReadStream(bundle.Length,DecryptBlock,Alive,container["chunks"]![0]!["length"]!.GetValue<int>());
        }
        else throw new InvalidDataException("UNSUPPORTED_PROTECTED_OPERATION");
        await ValidateAndPrepare();await ShowCurrent();
    }
    async Task<byte[]> DecryptBlock(int index)
    {
        Alive();using var key=await Release(index,"READ");Alive();
        var chunk=container["chunks"]![index]!;var bytes=bundle!.ReadCipher(index);var plain=new byte[bytes.Length];
        try{using var aes=new AesGcm(key.Bytes,16);aes.Decrypt(Convert.FromBase64String(chunk["nonce"]!.GetValue<string>()),bytes,Convert.FromBase64String(chunk["tag"]!.GetValue<string>()),plain,Encoding.UTF8.GetBytes(Context(chunk)));Alive();Program.Record(config.Log,"CHUNK_DECRYPTED",new{index,bytes=plain.Length});return plain;}
        catch{CryptographicOperations.ZeroMemory(plain);throw;}
    }
    async Task EncryptStream()
    {
        var source=new FileStream(config.File,FileMode.Open,FileAccess.Read,FileShare.Read);
        try{
            var legacy=config.Format==null;var format=legacy?"pdf":config.Format!;
            if(!ProtectedBundle.Formats.Contains(format)||source.Length<1||source.Length>(legacy?1024*1024:ProtectedBundle.MaxBytes))throw new InvalidDataException("ASSET_LIMIT");
            var hash=Convert.ToHexStringLower(await SHA256.HashDataAsync(source,stopped.Token));source.Position=0;
            var challengeArgs=new List<object>{device,config.Sources,source.Length,config.LocalAuthority};if(!legacy)challengeArgs.Add(format);
            var creation=await Post(config.Api,"/creation-challenge",challengeArgs);
            var beginArgs=new List<object>{device,config.Sources,source.Length,config.LocalAuthority,creation["challenge"]!.GetValue<string>(),Sign(creation["binding"]!.GetValue<string>())};if(!legacy)beginArgs.Add(format);
            container=(await Post(config.Api,"/deliveries",beginArgs)).AsObject();
            if(container["expectedSourceHash"]!.GetValue<string>()!=hash)throw new InvalidDataException("SOURCE_CONTENT_MISMATCH");
            expectedPolicy=container["expectedPolicy"]!.GetValue<string>();container.Remove("expectedSourceHash");container.Remove("expectedPolicy");
            StartGuard();_=Task.Run(Heartbeat);
            using(var output=legacy?null:new FileStream(config.Output,FileMode.CreateNew,FileAccess.Write,FileShare.None)){
                if(output!=null)await output.WriteAsync(new byte[ProtectedBundle.DataOffset],stopped.Token);
                foreach(var node in container["chunks"]!.AsArray()){
                    Alive();var chunk=node!;var length=chunk["length"]!.GetValue<int>();var plain=new byte[length];
                    try{await source.ReadExactlyAsync(plain,stopped.Token);using var key=await Release(chunk["index"]!.GetValue<int>(),"WRITE_CANDIDATE");
                        var nonce=RandomNumberGenerator.GetBytes(12);var tag=new byte[16];var ciphertext=new byte[length];using var aes=new AesGcm(key.Bytes,16);aes.Encrypt(nonce,plain,ciphertext,tag,Encoding.UTF8.GetBytes(Context(chunk)));
                        chunk["nonce"]=Convert.ToBase64String(nonce);chunk["tag"]=Convert.ToBase64String(tag);chunk["hash"]=Program.Hash(ciphertext);
                        if(legacy)chunk["ciphertext"]=Convert.ToBase64String(ciphertext);else await output!.WriteAsync(ciphertext,stopped.Token);
                    }finally{CryptographicOperations.ZeroMemory(plain);}
                }
                if(output!=null){output.Position=0;await output.WriteAsync(ProtectedBundle.HeaderBytes(container),stopped.Token);output.Flush(true);}
            }
            if(legacy)await File.WriteAllTextAsync(config.Output,container.ToJsonString(Program.Json),stopped.Token);
            source.Position=0;content=source;source=null!;Program.Record(config.Log,"CIPHERTEXT_STORED",new{format,chunks=container["chunks"]!.AsArray().Count});
        }finally{source?.Dispose();}
    }
    async Task SealOutput()
    {
        if(container["protocol"]!.GetValue<string>()=="DULI-RA-1"){await File.WriteAllTextAsync(config.Output+".sealing",container.ToJsonString(Program.Json));File.Move(config.Output+".sealing",config.Output,true);}
        else{using var file=new FileStream(config.Output,FileMode.Open,FileAccess.Write,FileShare.None);await file.WriteAsync(ProtectedBundle.HeaderBytes(container),stopped.Token);file.Flush(true);}
    }
    async Task ValidateAndPrepare()
    {
        Alive();var header=new byte[16];content!.Position=0;int read=content.Read(header);content.Position=0;
        if(Format=="pdf"){
            if(read<5||Encoding.ASCII.GetString(header,0,5)!="%PDF-")throw new InvalidDataException("MIME_MISMATCH");
            document=await PdfDocument.LoadFromStreamAsync(content.AsRandomAccessStream());
            if(document.PageCount<1||document.PageCount>2000)throw new InvalidDataException("PDF_PAGE_LIMIT");
        }else if(new[]{"docx","pptx","xlsx","zip"}.Contains(Format)){
            if(read<4||header[0]!=80||header[1]!=75)throw new InvalidDataException("MIME_MISMATCH");
            archive=await Task.Run(()=>new SafeArchive(content,Format!="zip"));
            await Task.Run(()=>{if(Format!="zip")archive.ValidateOfficeType(Format);archive.VerifyEntries(Alive,Format=="zip");});
            var root=Format switch{"docx"=>"word/document.xml","pptx"=>"ppt/presentation.xml","xlsx"=>"xl/workbook.xml",_=>null};
            if(root!=null&&archive.Zip.GetEntry(root)==null)throw new InvalidDataException("OFFICE_FORMAT_MISMATCH");PrepareParts();
        }else if(new[]{"png","jpg","jpeg","webp"}.Contains(Format)){
            var valid=Format switch{"png"=>header.AsSpan(0,8).SequenceEqual(new byte[]{137,80,78,71,13,10,26,10}),"jpg" or "jpeg"=>header[0]==255&&header[1]==216&&header[2]==255,"webp"=>Encoding.ASCII.GetString(header,0,4)=="RIFF"&&Encoding.ASCII.GetString(header,8,4)=="WEBP",_=>false};if(!valid)throw new InvalidDataException("MIME_MISMATCH");
        }else{
            if(header.AsSpan(0,read).Contains((byte)0)||Encoding.ASCII.GetString(header,0,Math.Min(read,4)).StartsWith("PK")||header[0]==0x4d&&header[1]==0x5a)throw new InvalidDataException("TEXT_BINARY_REJECTED");
        }
    }
    async Task ChangePage(int direction)
    {
        if(frozen)return;var next=currentPage+direction;if(next<0||document!=null&&next>=document.PageCount)return;
        try{using(var renewal=await Release(0,"HEARTBEAT")){}currentPage=next;await ShowCurrent();}catch(Exception error){Freeze(ErrorCode(error));}
    }
    async Task ShowCurrent()
    {
        await renderingGate.WaitAsync(stopped.Token);
        try{await ShowOne();}finally{renderingGate.Release();}
    }
    async Task ShowOne()
    {
        Alive();pdfTools.Visibility=Format=="pdf"?Visibility.Visible:Visibility.Collapsed;image.Source=null;textPreview.Text="";textPreview.Visibility=Visibility.Collapsed;sheetGrid.Children.Clear();sheetGrid.RowDefinitions.Clear();sheetGrid.ColumnDefinitions.Clear();pdfStream?.Dispose();pdfStream=null;
        if(Format=="pdf")await RenderPage(currentPage);
        else if(new[]{"png","jpg","jpeg","webp"}.Contains(Format)){content!.Position=0;await RenderImage(content);}
        else if(archive!=null)await ShowArchive();
        else await ShowText();
        Alive();Program.Record(config.Log,"PAGE_VISIBLE",new{index=currentPage,format=Format,controlledLimit=2*1024*1024});
    }
    async Task RenderPage(int index)
    {
        using var page=document!.GetPage((uint)index);var size=page.Size;
        if(!double.IsFinite(size.Width)||!double.IsFinite(size.Height)||size.Width<=0||size.Height<=0||size.Width>20000||size.Height>20000)throw new InvalidDataException("PAGE_LIMIT");
        double sourceWidth=size.Width/(pdfZoom?2:1),sourceHeight=size.Height/(pdfZoom?2:1);double scale=Math.Min(280/sourceWidth,380/sourceHeight);uint width=(uint)Math.Max(1,Math.Floor(sourceWidth*scale)),height=(uint)Math.Max(1,Math.Floor(sourceHeight*scale));
        var options=new PdfPageRenderOptions{DestinationWidth=width,DestinationHeight=height,BitmapEncoderId=Windows.Graphics.Imaging.BitmapEncoder.JpegEncoderId};if(pdfZoom)options.SourceRect=new Windows.Foundation.Rect((pdfRegion%2)*sourceWidth,(pdfRegion/2)*sourceHeight,sourceWidth,sourceHeight);
        pdfStream=new InMemoryRandomAccessStream();await page.RenderToStreamAsync(pdfStream,options);
        if(pdfStream.Size>128*1024)throw new InvalidDataException("PAGE_ENCODED_LIMIT");
        pdfStream.Seek(0);await RenderImage(pdfStream.AsStreamForRead());
    }
    async Task ExportReviewed()
    {
        if(frozen||Format=="zip")return;
        var save=new SaveFileDialog{Title="独立授权普通导出；导出后不再受撤权控制",Filter=Format.ToUpperInvariant()+"|*."+Format,DefaultExt="."+Format,FileName="独立授权资料."+Format};if(save.ShowDialog(window)!=true)return;
        try{using(var permit=await Release(0,"EXPORT_ORDINARY")){}Alive();using var output=new FileStream(save.FileName,FileMode.CreateNew,FileAccess.Write,FileShare.None);content!.Position=0;var bytes=new byte[65536];try{for(;;){Alive();int count=await content.ReadAsync(bytes,stopped.Token);if(count==0)break;await output.WriteAsync(bytes.AsMemory(0,count),stopped.Token);}}finally{CryptographicOperations.ZeroMemory(bytes);}output.Flush(true);Program.Record(config.Log,"REVIEWED_EXPORT_COMPLETED",new{format=Format});}catch(Exception error){Freeze(ErrorCode(error));}
    }
}
