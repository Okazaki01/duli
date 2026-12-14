using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Diagnostics;
using System.Reflection;

if(args.Contains("--occupy-job")){Console.WriteLine("ready");Console.ReadLine();return;}
if(args.Length==2 && args[0]=="--job-boundary"){
    var tested=Assembly.LoadFrom(Path.GetFullPath(args[1]));
    tested.GetType("Program",true)!.GetMethod("LimitResources",BindingFlags.NonPublic|BindingFlags.Static)!.Invoke(null,null);
    var self=Environment.ProcessPath!;
    ProcessStartInfo Command(){
        var start=new ProcessStartInfo(self){UseShellExecute=false,RedirectStandardInput=true,RedirectStandardOutput=true,CreateNoWindow=true};
        start.ArgumentList.Add(Assembly.GetExecutingAssembly().Location);
        start.ArgumentList.Add("--occupy-job");
        return start;
    }
    using var second=Process.Start(Command())!;
    try {
        if(await second.StandardOutput.ReadLineAsync()!="ready")throw new Exception("JOB_FIXTURE_FAILED");
        try {using var third=Process.Start(Command())!; third.StandardInput.Close();
            if(await third.StandardOutput.ReadLineAsync()=="ready") throw new Exception("THIRD_PROCESS_UNEXPECTEDLY_STARTED");
            Console.WriteLine("Confirmed third process did not run under actual protected Job limit");}
        catch(System.ComponentModel.Win32Exception e){Console.WriteLine(JsonSerializer.Serialize(new{protectedJob=true,thirdProcessDenied=true,win32=e.NativeErrorCode}));}
    }finally{second.StandardInput.Close();await second.WaitForExitAsync();}
    return;
}

if(args.Contains("--stall")){
    var sample=new byte[131072];
    int checks=0;
    var input=new MixedInput("txt",sample.Length,SHA256.HashData(sample),_=>Task.FromResult<Stream>(new MemoryStream(sample,false)),
        async token=>{
            // One preflight, followed by first authenticated 64KiB frame sent.
            if(++checks==10) {
                Console.WriteLine("BROKER_STALLED");
                await Task.Delay(Timeout.Infinite,token);
            }
            return Stopwatch.GetTimestamp()+4*Stopwatch.Frequency;
        });
    await MixedInputProcessor.ProcessInputs([input],CancellationToken.None,
        (exchange,token)=>ProbeDockerTransport.Run(exchange,token,(_,id)=>Console.WriteLine("CONTAINER "+id)));
    return;
}
var text=Encoding.UTF8.GetBytes("synthetic first\nsecond\nthird");
var image=new byte[]{0,10,1,10};
var guardCalls=0;
Task<long> Check(CancellationToken token){token.ThrowIfCancellationRequested();guardCalls++;return Task.FromResult(Stopwatch.GetTimestamp()+4*Stopwatch.Frequency);}
MixedInput Input(string format,byte[] bytes) => new(format,bytes.Length,SHA256.HashData(bytes),
    _=>Task.FromResult<Stream>(new MemoryStream(bytes,false)), Check);
var inputs=new[]{Input("txt",text),Input("png",image)};
var stats=await MixedInputProcessor.ProcessInputs(inputs,CancellationToken.None,(exchange,token)=>ProbeDockerTransport.Run(exchange,token));
if(stats[0].Lines!=3 || stats[1].Lines!=0 || stats[0].Bytes!=text.Length || stats[1].Bytes!=image.Length)
    throw new InvalidDataException("Unexpected count");
try {
    var changed=inputs[0] with { ExpectedHash=SHA256.HashData(image) };
    await MixedInputProcessor.ProcessInputs([changed],CancellationToken.None,(exchange,token)=>ProbeDockerTransport.Run(exchange,token));
    throw new Exception("Mismatch accepted");
} catch(InvalidDataException e) when(e.Message=="MIXED_INPUT_CHANGED") {}
var attempts=0;
var denied=inputs[0] with { Check=token => ++attempts>=4?Task.FromException<long>(new UnauthorizedAccessException("synthetic revoked")):Check(token) };
try {
    await MixedInputProcessor.ProcessInputs([denied],CancellationToken.None,(exchange,token)=>ProbeDockerTransport.Run(exchange,token));
    throw new Exception("Guard bypassed");
} catch(UnauthorizedAccessException) {}
int opened=0;
var switched=inputs[0] with { Open = token => Task.FromResult<Stream>(
    new MemoryStream(++opened==1?text:text.Select(b=>(byte)(b^1)).ToArray(),false)) };
try {
    await MixedInputProcessor.ProcessInputs([switched],CancellationToken.None,(exchange,token)=>ProbeDockerTransport.Run(exchange,token));
    throw new Exception("Changed second handle accepted");
} catch(InvalidDataException e) when(e.Message=="MIXED_INPUT_CHANGED") {}
var firstUntil=Stopwatch.GetTimestamp()+Stopwatch.Frequency/4;
var expiring=inputs[0] with {Check=token=>Task.FromResult(firstUntil)};
var slow=inputs[1] with {Open=async token=>{await Task.Delay(450,token);return new MemoryStream(image,false);}};
try {
    await MixedInputProcessor.ProcessInputs([expiring,slow],CancellationToken.None,(exchange,token)=>ProbeDockerTransport.Run(exchange,token));
    throw new Exception("Second source prolonged first grant");
} catch(UnauthorizedAccessException e) when(e.Message=="MIXED_PERMIT_EXPIRED") {}
Console.WriteLine(JsonSerializer.Serialize(new{at=DateTimeOffset.UtcNow,host="Windows",converter="Docker Linux network none",syntheticHashMismatchDenied=true,midReadDenied=true,changedSecondHandleDenied=true,firstSourceExpiryDuringSecondDenied=true,guardCalls,stats}));
