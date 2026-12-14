using System.Diagnostics;
using System.IO;
internal static class ProbeDockerTransport {
    private const string Image = "python@sha256:b18b261e1b4974b4f321451ad5251ded85abb22c2b8b262da527dda1d031ab30";
    // No paths, credentials, user code or file names cross this pipe.
    private const string CountProgram = """
import sys, struct, signal, json, time, os
signal.signal(signal.SIGALRM,lambda *_: os._exit(124))
signal.setitimer(signal.ITIMER_REAL, 4)
src = sys.stdin.buffer
rows = []
while True:
    header = src.read(9)
    if not header:
        break
    if len(header) != 9 or len(rows) >= 16:
        sys.exit(2)
    textual, size = struct.unpack('>BQ', header)
    if textual > 1 or not 0 < size <= 67108864:
        sys.exit(2)
    left, lines, last = size, 0, None
    while left:
        permit = src.read(12)
        if len(permit) != 12:
            sys.exit(2)
        expiry, count = struct.unpack('>QI',permit)
        seconds = expiry/1000 - time.time()
        if not 0 < seconds <= 4 or not 0 < count <= min(left,65536):
            sys.exit(3)
        signal.setitimer(signal.ITIMER_REAL, seconds)
        block = src.read(count)
        if len(block) != count:
            sys.exit(2)
        left -= len(block)
        if textual:
            lines += block.count(b'\n')
            last = block[-1]
        print('OK', flush=True)
    rows.append([size, lines + int(textual and last != 10)])
print(json.dumps(rows))
""";
    private static Process Start(IEnumerable<string> args)
    {
        var exe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Programs", "DockerDesktop", "resources", "bin", "docker.exe");
        var info = new ProcessStartInfo(exe) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true,
            RedirectStandardInput = true, RedirectStandardError = true
        };
        info.ArgumentList.Add("--host=npipe:////./pipe/dockerDesktopLinuxEngine");
        foreach (var arg in args) info.ArgumentList.Add(arg);
        var p = Process.Start(info) ?? throw new IOException("MIXED_PROCESS_UNAVAILABLE");
        p.BeginErrorReadLine(); // Drain; converter errors never enter application logs.
        return p;
    }
    private static async Task<string> Command(string[] args, CancellationToken token)
    {
        using var p = Start(args);
        try {
            p.StandardInput.Close();
            var output = p.StandardOutput.ReadToEndAsync(token);
            await p.WaitForExitAsync(token);
            if (p.ExitCode != 0) throw new IOException("MIXED_SANDBOX_COMMAND_FAILED");
            return (await output).Trim();
        } finally { if (!p.HasExited) p.Kill(true); }
    }

    internal static async Task<IReadOnlyList<MixedTaskInputStat>> Run(
        MixedExchange exchange,CancellationToken token,Action<string,string>? containerCreated=null)
    {
        var name = "duli-r4-" + Guid.NewGuid().ToString("N");
        string id="";
        try {
        id = await Command(["create","--rm","--pull=never","--name",name,"--label","duli.r4="+name,
            "--network=none","--read-only","--user=1000:1000","--cap-drop=ALL","--security-opt=no-new-privileges",
            "--memory=64m","--memory-swap=64m","--pids-limit=16","--cpus=0.25","--log-driver=none",
            "--ulimit","core=0","--interactive",Image,"python","-I","-B","-u","-c",CountProgram],token);
        if(id.Length!=64 || !id.All(Uri.IsHexDigit)) throw new IOException("MIXED_CONTAINER_ID");
            containerCreated?.Invoke(name,id);
            using var child = Start(["start","-a","-i",id]);
            try {
                var result=await exchange(child.StandardInput.BaseStream,child.StandardOutput,token);
                await child.WaitForExitAsync(token);
                if(child.ExitCode!=0) throw new IOException("MIXED_TRANSFORM_FAILED");
                return result;
            } finally { if(!child.HasExited) child.Kill(true); }
        } finally {
            using var cleanup = new CancellationTokenSource(TimeSpan.FromSeconds(12));
            // The daemon may have created the container before the CLI lost its response.
            var owned=await Command(["ps","-aq","--no-trunc","--filter","name=^/"+name+"$","--filter","label=duli.r4="+name],cleanup.Token);
            if(owned.Length!=0) {
                if(owned.Length!=64 || !owned.All(Uri.IsHexDigit) || (id.Length==64 && owned!=id))
                    throw new IOException("MIXED_CLEANUP_UNCONFIRMED");
                await Command(["rm","--force",owned],cleanup.Token);
            }
        }
    }
}