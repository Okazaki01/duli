using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using Microsoft.Win32;
using Windows.Data.Pdf;
using Windows.Storage.Streams;
using System.Runtime.InteropServices;

static class Program
{
    static nint resourceJob;
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern nint CreateJobObject(nint attributes,string? name);
    [DllImport("kernel32.dll",SetLastError=true)]static extern bool SetInformationJobObject(nint job,int type,ref JobLimits data,uint length);
    [DllImport("kernel32.dll",SetLastError=true)]static extern bool AssignProcessToJobObject(nint job,nint process);
    [DllImport("kernel32.dll",SetLastError=true)]static extern bool QueryInformationJobObject(nint job,int type,nint data,uint length,out uint returned);
    [StructLayout(LayoutKind.Sequential)]struct BasicLimits {public long processTime,jobTime;public uint flags;public nuint minWorking,maxWorking;public uint active;public nuint affinity;public uint priority,scheduling;}
    [StructLayout(LayoutKind.Sequential)]struct Counters {public ulong readOps,writeOps,otherOps,readBytes,writeBytes,otherBytes;}
    [StructLayout(LayoutKind.Sequential)]struct JobLimits {public BasicLimits basic;public Counters counters;public nuint processMemory,jobMemory,peakProcess,peakJob;}
    static void LimitResources(){
        resourceJob=CreateJobObject(0,null);var limits=new JobLimits{basic=new BasicLimits{flags=0x2000|0x200|0x8,active=2},jobMemory=256*1024*1024};
        if(resourceJob==0||!SetInformationJobObject(resourceJob,9,ref limits,(uint)Marshal.SizeOf<JobLimits>())||!AssignProcessToJobObject(resourceJob,Process.GetCurrentProcess().Handle))throw new Exception("PROTECTED_RESOURCE_ISOLATION_UNAVAILABLE");
    }
    internal static void RecordJobMembers(string path,string point)
    {
        // JOBOBJECT_BASIC_PROCESS_ID_LIST uses pointer-sized elements.
        const int capacity = 16;
        int size = 8 + capacity * IntPtr.Size;
        nint buffer = Marshal.AllocHGlobal(size);
        try {
            if (!QueryInformationJobObject(resourceJob,3,buffer,(uint)size,out _))
                throw new InvalidOperationException("PROTECTED_JOB_QUERY_FAILED");
            int assigned=Marshal.ReadInt32(buffer), listed=Marshal.ReadInt32(buffer,4);
            if(listed<0 || listed>capacity || assigned!=listed)
                throw new InvalidOperationException("PROTECTED_JOB_SNAPSHOT_INCOMPLETE");
            int[] pids=new int[listed];
            for(int i=0;i<listed;i++)pids[i]=checked((int)Marshal.ReadIntPtr(buffer,8+i*IntPtr.Size));
            Record(path,"JOB_MEMBERS",new{point,assigned,pids});
        } finally {Marshal.FreeHGlobal(buffer);}
    }
    public static readonly JsonSerializerOptions Json = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping, PropertyNameCaseInsensitive = true };
    public static string Encode(object? value) => JsonSerializer.Serialize(value, Json);
    public static string Hash(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));
    public static void Record(string path, string kind, object? facts = null)
    {
        var line = Encode(new { kind, at = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), facts });
        File.AppendAllText(path, line + "\n");
        Console.WriteLine(line);
    }
    [STAThread]
    static void Main(string[] args)
    {
        if(args.Length==1&&args[0]=="--budget-probe"){using var slot=ViewerSlot.Acquire();Console.WriteLine(Encode(new{kind="BUDGET_PROBE",kernelName=slot.KernelName,sessionId=Process.GetCurrentProcess().SessionId,controlledBytes=2*1024*1024}));Console.ReadLine();return;}
        if (args.Length == 4 && args[0] == "--watchdog") { Watchdog(int.Parse(args[1]), long.Parse(args[2]), args[3]); return; }
        var config = JsonSerializer.Deserialize<Bootstrap>(Convert.FromBase64String(Console.ReadLine() ?? ""), Json) ?? throw new Exception("BOOTSTRAP_REQUIRED");
        if (config.Mode is not ("import" or "view"))
            throw new InvalidDataException("UNSUPPORTED_PROTECTED_OPERATION");
        if (!Path.IsPathFullyQualified(config.Profile) || !Path.IsPathFullyQualified(config.Log) || config.TrustKey.Length < 300) throw new Exception("INVALID_BOOTSTRAP");
        foreach (var endpoint in new[] { config.Api, config.Krs }) {
            var uri = new Uri(endpoint);
            if (uri.Scheme != "https" && !(config.Test && uri.Host == "127.0.0.1")) throw new Exception("HTTPS_REQUIRED");
        }
        Directory.CreateDirectory(config.Profile);
        if(new[]{"PROTECTED_DATABASE_URL","PROTECTED_KRS_TOKEN","PROTECTED_WITNESS_TOKEN","CPA_VAULT_KEY","OPENAI_API_KEY"}.Any(name=>!string.IsNullOrEmpty(Environment.GetEnvironmentVariable(name))))throw new Exception("PROTECTED_ENVIRONMENT_LEAK");
        using var viewerSlot=ViewerSlot.Acquire();
        LimitResources();
        var app = new Application();
        var runtime = new Runtime(config, app);
        app.Startup += async (_, _) => await runtime.Start();
        app.Run();
    }
    static void Watchdog(int parentId, long birth, string log)
    {
        using var parent = Process.GetProcessById(parentId);
        if (parent.StartTime.ToUniversalTime().Ticks != birth) return;
        long deadline = Stopwatch.GetTimestamp() + 5 * Stopwatch.Frequency;
        var reader = Task.Run(() => {
            string? line;
            while ((line = Console.ReadLine()) != null) {
                if (long.TryParse(line, out var requested)) {
                    if(Stopwatch.GetTimestamp()>=Interlocked.Read(ref deadline))break;
                    Interlocked.Exchange(ref deadline, Math.Min(requested, Stopwatch.GetTimestamp() + 5 * Stopwatch.Frequency));
                }
            }
            Interlocked.Exchange(ref deadline, 0);
        });
        while (!parent.HasExited) {
            if (Stopwatch.GetTimestamp() >= Interlocked.Read(ref deadline)) {
                // A saturated log volume must not keep the plaintext process alive.
                var evidence = Task.Run(() => { try { Record(log, "WATCHDOG_EXPIRED", new { parentId }); } catch { } });
                evidence.Wait(30);
                // The watchdog is itself a child. Killing the whole tree could kill
                // this watchdog before it reaches the target parent. Job closure
                // removes remaining helpers after this single target terminates.
                parent.Kill(); parent.WaitForExit(); return;
            }
            Thread.Sleep(25);
        }
    }
}

record Bootstrap(string Mode, string Api, string Krs, string Cookie, string Csrf, string Profile, string File, string Output, string Log, string TrustKey, string LocalAuthority, string[] Sources, bool Test, string EnrollmentCode, string? Fault=null,string? Format=null);
record DeviceState(string Id, string Name, string BootId);

sealed class SecureBuffer : IDisposable
{
    [DllImport("kernel32.dll",SetLastError=true)]static extern bool VirtualLock(nint address,nuint size);
    [DllImport("kernel32.dll",SetLastError=true)]static extern bool VirtualUnlock(nint address,nuint size);
    public byte[] Bytes {get;}
    readonly nint address;
    bool disposed;
    public SecureBuffer(int length){
        Bytes=GC.AllocateArray<byte>(length,pinned:true);
        if(length>0){address=Marshal.UnsafeAddrOfPinnedArrayElement(Bytes,0);if(!VirtualLock(address,(nuint)length))throw new InvalidOperationException("PROTECTED_KEY_MEMORY_UNAVAILABLE");}
    }
    public void Dispose(){if(disposed)return;disposed=true;CryptographicOperations.ZeroMemory(Bytes);if(address!=0)VirtualUnlock(address,(nuint)Bytes.Length);}
}

sealed partial class Runtime
{
    readonly Bootstrap config;
    readonly Application app;
    readonly HttpClient http = new() { Timeout = TimeSpan.FromMilliseconds(3000) };
    readonly Window window = new() { Title = "独砺 · 受保护 PDF", Width = 940, Height = 800, Background = new SolidColorBrush(Color.FromRgb(19, 27, 31)) };
    readonly Image image = new() { Stretch = Stretch.Uniform };
    readonly TextBlock status = new() { Foreground = Brushes.LightGray, Margin = new Thickness(12), Text = "正在核验授权…" };
    readonly Button confirm = new() { Content = "确认加密交付", Margin = new Thickness(12), IsEnabled = false };
    readonly Button export = new() {Content="按独立授权另存 PDF",Margin=new Thickness(8),Visibility=Visibility.Collapsed,IsEnabled=false};
    readonly Button previousPage=new(){Content="上一页",Margin=new Thickness(8),IsEnabled=false},nextPage=new(){Content="下一页",Margin=new Thickness(8),IsEnabled=false};
    readonly CancellationTokenSource stopped = new();
    RSACng identity = null!;
    string device = "", viewer = Guid.NewGuid().ToString();
    int sequence;
    JsonObject container = null!;
    PdfDocument? document;
    InMemoryRandomAccessStream? pdfStream;
    Process? guard;
    long deadline;
    volatile bool frozen;
    int currentPage;
    string? authorizationVector;
    string? expectedPolicy;
    long uiPulse=Stopwatch.GetTimestamp();

    public Runtime(Bootstrap config, Application app)
    {
        this.config = config; this.app = app;
        ThemeWindow(window);
        var pulse=new System.Windows.Threading.DispatcherTimer{Interval=TimeSpan.FromMilliseconds(200)};pulse.Tick+=(_,_)=>Interlocked.Exchange(ref uiPulse,Stopwatch.GetTimestamp());pulse.Start();
        var panel = new DockPanel();
        var pager=new StackPanel{Orientation=Orientation.Horizontal};var previous=previousPage;var next=nextPage;
        AutomationProperties.SetAutomationId(next,"protected-next-page");AutomationProperties.SetAutomationId(previous,"protected-previous-page");
        previous.Click+=async(_,_)=>await ChangePage(-1);next.Click+=async(_,_)=>await ChangePage(1);pager.Children.Add(previous);pager.Children.Add(next);DockPanel.SetDock(pager,Dock.Bottom);panel.Children.Add(pager);
        DockPanel.SetDock(status, Dock.Top); DockPanel.SetDock(confirm, Dock.Bottom);
        panel.Children.Add(status);panel.Children.Add(confirm);SetupContent(panel);window.Content = panel;
        DockPanel.SetDock(export,Dock.Top);panel.Children.Insert(0,export);AutomationProperties.SetAutomationId(export,"protected-reviewed-export");export.Click+=async(_,_)=>await ExportReviewed();
        AutomationProperties.SetAutomationId(confirm, "protected-confirm");
        confirm.Click += async (_, _) => await Confirm();
        window.Closed += (_, _) => Freeze("VIEW_CLOSED");
        SystemEvents.SessionSwitch += (_, _) => Freeze("SESSION_CHANGED");
        SystemEvents.PowerModeChanged += (_, _) => Freeze("POWER_CHANGED");
    }
    async Task<JsonNode> Post(string baseUrl, string path, object body)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, baseUrl + path);
        request.Headers.Add("Cookie", config.Cookie); request.Headers.Add("X-CSRF-Token", config.Csrf);request.Headers.Add("Origin",new Uri(config.Api).GetLeftPart(UriPartial.Authority));
        request.Content = new StringContent(Program.Encode(body), Encoding.UTF8, "application/json");
        using var response = await http.SendAsync(request, stopped.Token);
        var text = await response.Content.ReadAsStringAsync(stopped.Token);
        if (!response.IsSuccessStatusCode) {
            var code = JsonNode.Parse(text)?["code"]?.GetValue<string>() ?? "SERVICE_UNAVAILABLE";
            throw new InvalidOperationException(code);
        }
        return JsonNode.Parse(text) ?? throw new Exception("INVALID_RESPONSE");
    }
    readonly object signingGate=new();
    string Sign(string value){lock(signingGate)return Convert.ToBase64String(identity.SignData(Encoding.UTF8.GetBytes(value), HashAlgorithmName.SHA256, RSASignaturePadding.Pss));}
    static CngKey NewRsa() => CngKey.Create(CngAlgorithm.Rsa, null, new CngKeyCreationParameters {
        ExportPolicy=CngExportPolicies.None,KeyUsage=CngKeyUsages.AllUsages,
        Parameters={new CngProperty("Length",BitConverter.GetBytes(3072),CngPropertyOptions.None)}
    });
    async Task Enroll()
    {
        using var bootRegistry=Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters");
        var boot=bootRegistry?.GetValue("BootId")?.ToString()??throw new InvalidOperationException("BOOT_ID_UNAVAILABLE");
        var path = Path.Combine(config.Profile, "device.json");
        if (File.Exists(path)) {
            var stored=JsonSerializer.Deserialize<DeviceState>(File.ReadAllText(path))!;
            if(stored.BootId!=boot)throw new InvalidOperationException("PROTECTED_BOOT_REAUTH_REQUIRED");
            identity=new RSACng(CngKey.Open(stored.Name));device=stored.Id;return;
        }
        var name="DULI-DEVICE-"+Guid.NewGuid();
        using var created=CngKey.Create(CngAlgorithm.Rsa,name,new CngKeyCreationParameters {
            ExportPolicy=CngExportPolicies.None,KeyUsage=CngKeyUsages.Signing,
            Parameters={new CngProperty("Length",BitConverter.GetBytes(3072),CngPropertyOptions.None)}
        });
        identity=new RSACng(created);
        var enrollmentCode=config.EnrollmentCode;
        if(string.IsNullOrEmpty(enrollmentCode)){
            var password=new PasswordBox{MaxLength=64,Margin=new Thickness(12)};
            var accept=new Button{Content="登记设备",Margin=new Thickness(12)};
            AutomationProperties.SetAutomationId(password,"protected-enrollment-code");AutomationProperties.SetAutomationId(accept,"protected-enrollment-submit");
            var panel=new StackPanel();panel.Children.Add(new TextBlock{Text="输入账号管理员提供的单次设备登记码",Margin=new Thickness(12)});panel.Children.Add(password);panel.Children.Add(accept);
            var prompt=new Window{Title="独砺 · 设备登记",Content=panel,Width=420,Height=190,Owner=window,WindowStartupLocation=WindowStartupLocation.CenterOwner};ThemeWindow(prompt);
            accept.Click+=(_,_)=>prompt.DialogResult=true;
            if(prompt.ShowDialog()!=true)throw new InvalidOperationException("PROTECTED_ENROLLMENT_REQUIRED");enrollmentCode=password.Password;password.Clear();
        }
        var challenge=await Post(config.Api,"/devices/challenge",new[]{identity.ExportSubjectPublicKeyInfoPem(),enrollmentCode});
        var result=await Post(config.Api,"/devices/enroll",new[]{challenge["challenge"]!.GetValue<string>(),Sign(challenge["binding"]!.GetValue<string>())});
        device=result["device"]!.GetValue<string>();File.WriteAllText(path,Program.Encode(new DeviceState(device,name,boot)));
        Program.Record(config.Log,"DEVICE_ENROLLED",new{device});
    }
    public async Task Start()
    {
        try {
            window.Show();Program.Record(config.Log,"RUNTIME_READY");await Enroll();await OpenProtectedAsset();window.Title="独砺 · 受保护 "+Format.ToUpperInvariant();
            if(frozen)return;
            if(config.Test)Program.RecordJobMembers(config.Log,"first-visible");
            status.Text=(config.Test?"TEST-CNG · ":"")+"在线授权 · "+Format.ToUpperInvariant()+" · 结构化安全预览";
            confirm.Visibility=config.Mode=="import"?Visibility.Visible:Visibility.Collapsed;confirm.IsEnabled=true;
            previousPage.IsEnabled=true;nextPage.IsEnabled=true;export.Content="按独立授权另存 "+Format.ToUpperInvariant();
            export.IsEnabled=true;
            Program.Record(config.Log,Format=="pdf"?"PDF_VISIBLE":"ASSET_VISIBLE",new{device,viewer,pages=document?.PageCount??0,format=Format,delivery=container["delivery"]!.GetValue<string>(),version=container["version"]!.GetValue<string>(),controlledLimit=2*1024*1024});
#if DULI_FAULT_TESTS
            if(config.Test&&config.Fault=="ui-hang")_=Task.Run(async()=>{await Task.Delay(500);_=app.Dispatcher.BeginInvoke(()=>{Program.Record(config.Log,"UI_HANG_INJECTED");Thread.Sleep(Timeout.Infinite);});});
#endif
        }catch(Exception error){Freeze(ErrorCode(error));}
    }
    void StartGuard()
    {
        var self=Environment.ProcessPath!;
        var start=new ProcessStartInfo(self){UseShellExecute=false,CreateNoWindow=true,RedirectStandardInput=true};
        if(Path.GetFileNameWithoutExtension(self).Equals("dotnet",StringComparison.OrdinalIgnoreCase))start.ArgumentList.Add(typeof(Runtime).Assembly.Location);
        start.ArgumentList.Add("--watchdog");start.ArgumentList.Add(Environment.ProcessId.ToString());start.ArgumentList.Add(Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks.ToString());start.ArgumentList.Add(config.Log);
        guard=Process.Start(start)!;
        Program.Record(config.Log,"WATCHDOG_STARTED",new{pid=guard.Id});
        deadline=Stopwatch.GetTimestamp()+5*Stopwatch.Frequency;RenewGuard(deadline);
    }
    void RenewGuard(long next)
    {
        if(frozen||guard!=null&&Stopwatch.GetTimestamp()>=Interlocked.Read(ref deadline))throw new Exception("SESSION_FROZEN");
        Interlocked.Exchange(ref deadline,next);
        guard?.StandardInput.WriteLine(next.ToString());guard?.StandardInput.Flush();
    }
    async Task<SecureBuffer> Release(int index,string purpose)
    {
        await releaseGate.WaitAsync(stopped.Token).ConfigureAwait(false);
        try{return await ReleaseOne(index,purpose).ConfigureAwait(false);}finally{releaseGate.Release();}
    }
    async Task<SecureBuffer> ReleaseOne(int index,string purpose)
    {
        using var ephemeral=await TakeRecipient();using var recipient=new RSACng(ephemeral);
        var publicKey=recipient.ExportSubjectPublicKeyInfoPem();
        var began=Stopwatch.GetTimestamp();
        var nonce=Guid.NewGuid().ToString();var seq=Interlocked.Increment(ref sequence);
        var chunk=container["chunks"]![index]!;
        var request=new object[]{container["delivery"]!.GetValue<string>(),device,viewer,Format,index,purpose,chunk["slot"]!.GetValue<string>(),publicKey,nonce,seq};
        var ticket=await Post(config.Api,"/challenges",request);
        var binding=ticket["binding"]!.GetValue<string>();
        var reply=await Post(config.Krs,"/release",new[]{ticket["challenge"]!.GetValue<string>(),Sign(binding)});
        var payload=reply[0]!.GetValue<string>();var signature=Convert.FromBase64String(reply[1]!.GetValue<string>());
        using var server=RSA.Create();server.ImportFromPem(config.TrustKey);
        if(!server.VerifyData(Encoding.UTF8.GetBytes(payload),signature,HashAlgorithmName.SHA256,RSASignaturePadding.Pss))throw new Exception("RESPONSE_SIGNATURE");
        var envelope=JsonNode.Parse(payload)!.AsArray();
        if(envelope[0]!.GetValue<string>()!="DULI-RA-ENVELOPE"||envelope[1]!.GetValue<string>()!=binding||envelope[3]!.GetValue<string>()!="RSA-OAEP-SHA256"||envelope[6]!.GetValue<string>()!=Program.Hash(Encoding.UTF8.GetBytes(config.TrustKey)))throw new Exception("RESPONSE_BINDING");
        var fields=JsonNode.Parse(binding)!.AsArray();
        if(fields[5]!.GetValue<string>()!=device||fields[7]!.GetValue<string>()!=viewer||fields[8]!.GetValue<string>()!=container["delivery"]!.GetValue<string>()||fields[9]!.GetValue<string>()!=container["version"]!.GetValue<string>()||fields[10]!.GetValue<string>()!=Format||fields[11]!.GetValue<int>()!=index||fields[12]!.GetValue<string>()!=purpose||fields[14]!.GetValue<string>()!=Program.Hash(Encoding.UTF8.GetBytes(publicKey))||fields[16]!.GetValue<string>()!=nonce||fields[17]!.GetValue<int>()!=seq)throw new Exception("RESPONSE_BINDING");
        if(authorizationVector!=null&&authorizationVector!=fields[19]!.GetValue<string>())throw new Exception("AUTHORIZATION_REVISION_CHANGED");
        if(expectedPolicy!=fields[21]!.GetValue<string>())throw new Exception("POLICY_BINDING");
        authorizationVector??=fields[19]!.GetValue<string>();
        _=app.Dispatcher.BeginInvoke(()=>export.Visibility=fields[24]!.GetValue<bool>()&&Format!="zip"?Visibility.Visible:Visibility.Collapsed);
        // Reserve 500ms for native window/process teardown inside the R1 five-second bound.
        var limit=Math.Min(began+4000*Stopwatch.Frequency/1000,Stopwatch.GetTimestamp()+Math.Max(0,fields[20]!.GetValue<long>()-DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())*Stopwatch.Frequency/1000);
        limit=Math.Min(limit,Interlocked.Read(ref uiPulse)+4*Stopwatch.Frequency);
        if(Stopwatch.GetTimestamp()>=limit||frozen)throw new Exception("RESPONSE_EXPIRED");
        if(guard!=null)RenewGuard(limit);
        if(purpose=="HEARTBEAT"||purpose=="EXPORT_ORDINARY")return new SecureBuffer(0);
        var key=new SecureBuffer(32);
        if(!recipient.TryDecrypt(Convert.FromBase64String(envelope[2]!.GetValue<string>()),key.Bytes,RSAEncryptionPadding.OaepSHA256,out var written)||written!=32){key.Dispose();throw new Exception("KEY_SIZE");}
        return key;
    }
    string Context(JsonNode chunk) => Program.Encode(new object[]{container["protocol"]!.GetValue<string>(),container["realm"]!.GetValue<string>(),container["delivery"]!.GetValue<string>(),container["version"]!.GetValue<string>(),Format,chunk["index"]!.GetValue<int>(),chunk["slot"]!.GetValue<string>(),chunk["length"]!.GetValue<int>()});
    async Task Heartbeat()
    {
        try {using var timer=new PeriodicTimer(TimeSpan.FromSeconds(2));do{using(var renewal=await Release(0,"HEARTBEAT")){} }while(await timer.WaitForNextTickAsync(stopped.Token));}
        catch {if(!stopped.IsCancellationRequested)Freeze("AUTHORIZATION_LOST");}
    }
    async Task Confirm()
    {
        if(frozen)return;confirm.IsEnabled=false;
        try {
            var manifest=Manifest();
            var encoded=Program.Encode(manifest);
            var preview=Program.Encode(new[]{"DULI-RA-CREATION-PREVIEW",manifest.delivery,Program.Hash(Encoding.UTF8.GetBytes(encoded)),viewer});
            var registered=await Post(config.Api,"/manifest",new[]{device,encoded,Sign(encoded),preview,Sign(preview)});
            var seal=await Post(config.Krs,"/seal",new[]{manifest.delivery});container["seal"]=seal.DeepClone();
            await SealOutput();
            Program.Record(config.Log,"REGISTRATION_READY",new{delivery=manifest.delivery,version=manifest.version,digest=registered["digest"]!.GetValue<string>()});
            // Trusted desktop parent commits ciphertext and provenance into the existing SQLite Asset Center.
            var reply=await Console.In.ReadLineAsync();
            var receipt=JsonNode.Parse(Convert.FromBase64String(reply??""))!.AsArray();
            if(receipt.Count!=3||receipt[0]!.GetValue<string>()!=config.LocalAuthority)throw new Exception("LOCAL_AUTHORITY_MISMATCH");
            var commit=Program.Encode(new[]{"DULI-RA-COMMIT",manifest.delivery,manifest.version,registered["digest"]!.GetValue<string>(),config.LocalAuthority,receipt[1]!.GetValue<string>(),receipt[2]!.GetValue<string>()});
            await File.WriteAllTextAsync(config.Output+".receipt",Program.Encode(new{commit,signature=Sign(commit)}));
            await Post(config.Api,"/activate",new[]{device,manifest.delivery,commit,Sign(commit)});
            status.Text="加密交付已确认";Program.Record(config.Log,"DELIVERY_ACTIVE",new{delivery=manifest.delivery,version=manifest.version});
        }catch(Exception error){Freeze(ErrorCode(error));}
    }
    void VerifySeal()
    {
        var seal=container["seal"]?.AsArray()??throw new Exception("MANIFEST_SIGNATURE_REQUIRED");
        var payload=seal[0]!.GetValue<string>();using var rsa=RSA.Create();rsa.ImportFromPem(config.TrustKey);
        if(!rsa.VerifyData(Encoding.UTF8.GetBytes(payload),Convert.FromBase64String(seal[1]!.GetValue<string>()),HashAlgorithmName.SHA256,RSASignaturePadding.Pss))throw new Exception("MANIFEST_SIGNATURE");
        var fields=JsonNode.Parse(payload)!.AsArray();
        if(fields[0]!.GetValue<string>()!="DULI-RA-MANIFEST"||fields[2]!.GetValue<string>()!=container["delivery"]!.GetValue<string>()||fields[3]!.GetValue<string>()!=container["version"]!.GetValue<string>()||fields[4]!.GetValue<string>()!=container["keyRecord"]!.GetValue<string>()||fields[6]!.GetValue<string>()!=Program.Hash(Encoding.UTF8.GetBytes(config.TrustKey)))throw new Exception("MANIFEST_BINDING");
        var manifest=Manifest();
        if(fields[1]!.GetValue<string>()!=Program.Hash(Encoding.UTF8.GetBytes(Program.Encode(manifest))))throw new Exception("MANIFEST_DIGEST");
        expectedPolicy=fields[5]!.GetValue<string>();
    }
    static string ErrorCode(Exception error) => error is CryptographicException?"CONTENT_AUTHENTICATION_FAILED":System.Text.RegularExpressions.Regex.IsMatch(error.Message,"^[A-Z_]+$")?error.Message:"RUNTIME_OPERATION_FAILED";
    void Freeze(string reason)
    {
        if(frozen)return;frozen=true;stopped.Cancel();
        if(!app.Dispatcher.CheckAccess()){_=app.Dispatcher.BeginInvoke(()=>FinishFreeze(reason));return;}
        FinishFreeze(reason);
    }
    void FinishFreeze(string reason)
    {
        var cleanupFailed=false;
        try{
#if DULI_FAULT_TESTS
            if(config.Test&&config.Fault=="cleanup")throw new IOException("SYNTHETIC_CLEANUP_FAILURE");
#endif
            content?.Dispose();bundle?.Dispose();archive?.Dispose();image.Source=null;textPreview.Text="";sheetGrid.Children.Clear();status.Text="授权已失效，查看已关闭。";confirm.IsEnabled=false;previousPage.IsEnabled=false;nextPage.IsEnabled=false;pdfStream?.Dispose();identity?.Dispose();
            var spare=nextRecipient;nextRecipient=null;if(spare!=null)_=spare.ContinueWith(task=>{if(task.IsCompletedSuccessfully)task.Result.Dispose();},TaskScheduler.Default);
        }catch{cleanupFailed=true;}
        try{Program.Record(config.Log,"FROZEN",new{reason,viewer,cleanupFailed});}catch{}
        try{guard?.StandardInput.Close();}catch{}
        // Ending this isolated native process removes parser and WPF caches as well.
        app.Dispatcher.BeginInvoke(()=>Process.GetCurrentProcess().Kill());
    }
}
