using System.IO.Pipes;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

Console.InputEncoding = Encoding.UTF8;
Console.OutputEncoding = new UTF8Encoding(false);

const int MaxLine = 128 * 1024;
const string Help = """
独砺本机 CLI

用法：
  dli --help
  dli status [--json]
  dli textbook search --book accounting --year 2026 --query "收入确认" [--limit 4] [--json]
  dli textbook read --book accounting --year 2026 --page 1 [--offset 0] [--length 1800] [--json]
  dli rag-mcp --host <主机> --user <受限账号> [--port 22] [--identity <私钥路径>] [--keyword-only]

book: accounting, audit, finance, strategy, law, tax
--pipe 用于连接指定的独砺本机配置；通常由扩展中心自动填写。
rag-mcp 使用预先授权的 SSH 受限账号；默认在本机生成查询向量并随查询发送服务器。
--keyword-only 明确关闭本机向量，使用服务器关键词检索。请先核对查询内容与接收方。
在独砺的扩展中心 → CLI tool 中先选择教材页码并确认授权。授权只在独砺运行期间有效。
命令只能读取授权范围内的教材 OCR；不提供 shell、笔记、密钥或其他 API。
输出可能包含个人资料或教材片段；交给其他 Agent 前请核对。
--json 输出机器可读的单个 JSON 对象；失败时返回非零退出码。
""";

if (args.Length > 0 && args[0] == "--serve")
{
    await Serve(args);
    return;
}

bool json = args.Contains("--json");
try
{
    var arguments = args.ToList();
    string pipeName = DefaultPipeName();
    int pipeIndex = arguments.IndexOf("--pipe");
    if (pipeIndex >= 0)
    {
        if (pipeIndex + 1 >= arguments.Count || !System.Text.RegularExpressions.Regex.IsMatch(arguments[pipeIndex + 1], "^duli-cli-[a-f0-9]{32}$"))
            throw new ArgumentException("--pipe 无效；请复制扩展中心提供的命令。");
        pipeName = arguments[pipeIndex + 1];
        arguments.RemoveRange(pipeIndex, 2);
        if (arguments.Contains("--pipe")) throw new ArgumentException("--pipe 不能重复。");
    }
    if (arguments.Count == 0 || arguments.SequenceEqual(["--help"]) || arguments.SequenceEqual(["help"]))
    {
        Console.WriteLine(Help);
        return;
    }
    if (arguments[0] == "rag-mcp")
    {
        await RunRagMcp(arguments.Skip(1).ToArray(), pipeName);
        return;
    }
    JsonObject request = ParseCommand(arguments.ToArray());
    using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(40));
    using var client = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut,
        PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
    await client.ConnectAsync(3000, timeout.Token);
    using var reader = new StreamReader(client, Encoding.UTF8, false, 4096, leaveOpen: true);
    using var writer = new StreamWriter(client, new UTF8Encoding(false), 4096, leaveOpen: true) { AutoFlush = true };
    await writer.WriteLineAsync(request.ToJsonString().AsMemory(), timeout.Token);
    string? line = await ReadLine(reader, timeout.Token);
    if (line is null) throw new InvalidOperationException("CLI_CONNECTION_CLOSED");
    JsonNode? response = JsonNode.Parse(line);
    if (response is not JsonObject result || result["ok"]?.GetValue<bool>() is not bool ok)
        throw new InvalidOperationException("CLI_RESPONSE_INVALID");
    Console.WriteLine(json ? result.ToJsonString() : result.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));
    if (!ok) Environment.ExitCode = 1;
}
catch (Exception error) when (error is ArgumentException or InvalidOperationException or IOException or TimeoutException or OperationCanceledException or JsonException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
{
    string code = error is ArgumentException ? "CLI_ARGUMENT_INVALID" : "CLI_UNAVAILABLE";
    string message = error is ArgumentException ? error.Message : "无法连接独砺本机 CLI；请启动独砺并在扩展中心检查 CLI tool 状态。";
    var result = new JsonObject { ["ok"] = false, ["error"] = code, ["message"] = message };
    Console.WriteLine(json ? result.ToJsonString() : result.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));
    Environment.ExitCode = 1;
}

static JsonObject ParseCommand(string[] args)
{
    var values = new Dictionary<string, string>(StringComparer.Ordinal);
    var positionals = new List<string>();
    for (int i = 0; i < args.Length; i++)
    {
        string arg = args[i];
        if (arg == "--json")
        {
            if (!values.TryAdd(arg, "true")) throw new ArgumentException("--json 不能重复。");
        }
        else if (arg.StartsWith("--", StringComparison.Ordinal))
        {
            if (++i >= args.Length || args[i].StartsWith("--", StringComparison.Ordinal) || !values.TryAdd(arg, args[i]))
                throw new ArgumentException("参数缺值或重复；请运行 dli --help。");
        }
        else positionals.Add(arg);
    }
    string command = string.Join(" ", positionals);
    var allowed = command switch
    {
        "status" => new[] { "--json" },
        "textbook search" => new[] { "--json", "--book", "--year", "--query", "--limit" },
        "textbook read" => new[] { "--json", "--book", "--year", "--page", "--offset", "--length" },
        _ => throw new ArgumentException("命令无效；请运行 dli --help。"),
    };
    if (values.Keys.Any(key => !allowed.Contains(key))) throw new ArgumentException("存在不支持的参数；请运行 dli --help。");
    if (command == "status") return new JsonObject { ["command"] = "status" };
    string book = Required("--book");
    if (!new[] { "accounting", "audit", "finance", "strategy", "law", "tax" }.Contains(book))
        throw new ArgumentException("book 无效；请运行 dli --help。");
    var request = new JsonObject { ["command"] = command == "textbook search" ? "textbook.search" : "textbook.read", ["book"] = book, ["year"] = Number("--year", null, 2026, 2040) };
    if (command == "textbook search")
    {
        string query = Required("--query").Trim();
        if (query.Length is < 2 or > 200) throw new ArgumentException("query 须为 2 至 200 个字符。");
        request["query"] = query;
        request["limit"] = Number("--limit", 4, 1, 6);
    }
    else
    {
        request["page"] = Number("--page", null, 1, 10000);
        request["offset"] = Number("--offset", 0, 0, 200000);
        request["length"] = Number("--length", 1800, 1, 6000);
    }
    return request;

    string Required(string name) => values.TryGetValue(name, out string? value) && value.Length > 0 ? value : throw new ArgumentException($"缺少 {name}。");
    int Number(string name, int? fallback, int minimum, int maximum)
    {
        if (!values.TryGetValue(name, out string? value) && fallback.HasValue) return fallback.Value;
        if (!int.TryParse(value, out int number) || number < minimum || number > maximum)
            throw new ArgumentException($"{name} 应为 {minimum} 至 {maximum} 的整数。");
        return number;
    }
}

static string DefaultPipeName()
{
    // Explicit test/alternate-profile routing; this never changes the active desktop profile.
    string? overrideName = Environment.GetEnvironmentVariable("DULI_CLI_PIPE");
    if (!string.IsNullOrEmpty(overrideName) && System.Text.RegularExpressions.Regex.IsMatch(overrideName, "^duli-cli-[a-f0-9]{32}$")) return overrideName;
    string dataDir = Path.GetFullPath(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "ZhihengCPA", "data")).ToLowerInvariant();
    return "duli-cli-" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(dataDir)))[..32];
}

static async Task<string?> ReadLine(TextReader reader, CancellationToken cancellationToken)
{
    var text = new StringBuilder();
    var buffer = new char[1];
    while (text.Length <= MaxLine)
    {
        int n = await reader.ReadAsync(buffer.AsMemory(), cancellationToken);
        if (n == 0) return text.Length == 0 ? null : text.ToString();
        if (buffer[0] == '\n') return text.ToString().TrimEnd('\r');
        text.Append(buffer[0]);
    }
    throw new InvalidOperationException("CLI_MESSAGE_TOO_LARGE");
}

static async Task RunRagMcp(string[] args, string pipeName)
{
    var values = new Dictionary<string, string>(StringComparer.Ordinal);
    bool keywordOnly = false;
    for (int index = 0; index < args.Length; index++)
    {
        string name = args[index];
        if (name == "--keyword-only")
        {
            if (keywordOnly) throw new ArgumentException("--keyword-only 不能重复。");
            keywordOnly = true;
        }
        else if (new[] { "--host", "--user", "--port", "--identity" }.Contains(name) && ++index < args.Length && values.TryAdd(name, args[index])) { }
        else throw new ArgumentException("rag-mcp 参数无效；请运行 dli --help。");
    }
    if (!values.TryGetValue("--host", out string? host) || !System.Text.RegularExpressions.Regex.IsMatch(host, "^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$") ||
        !values.TryGetValue("--user", out string? user) || !System.Text.RegularExpressions.Regex.IsMatch(user, "^[A-Za-z_][A-Za-z0-9_.-]{0,31}$"))
        throw new ArgumentException("请填写有效的 --host 和 SSH 受限 --user。");
    string port = values.GetValueOrDefault("--port", "22");
    if (!int.TryParse(port, out int portNumber) || portNumber is < 1 or > 65535) throw new ArgumentException("SSH 端口无效。");
    string ssh = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "OpenSSH", "ssh.exe");
    if (!File.Exists(ssh)) throw new InvalidOperationException("SSH_UNAVAILABLE");
    var start = new ProcessStartInfo(ssh) { UseShellExecute = false, CreateNoWindow = true,
        RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
        StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8 };
    // MCP clients can launch us with a reduced environment. Win32 OpenSSH needs this OS directory even with -F NUL.
    if (!start.Environment.TryGetValue("ProgramData", out string? programData) || string.IsNullOrWhiteSpace(programData))
        start.Environment["ProgramData"] = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
    foreach (string value in new[] { "-T", "-F", "NUL", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "PermitLocalCommand=no", "-p", port, "-l", user })
        start.ArgumentList.Add(value);
    if (values.TryGetValue("--identity", out string? identity))
    {
        string path = Path.GetFullPath(identity);
        if (!File.Exists(path)) throw new ArgumentException("指定的 SSH 身份文件不存在。");
        start.ArgumentList.Add("-o"); start.ArgumentList.Add("IdentitiesOnly=yes"); start.ArgumentList.Add("-i"); start.ArgumentList.Add(path);
    }
    start.ArgumentList.Add("--"); start.ArgumentList.Add(host);
    using var sshProcess = Process.Start(start) ?? throw new InvalidOperationException("SSH_UNAVAILABLE");
    using var outputLock = new SemaphoreSlim(1, 1);
    using var lifetime = new CancellationTokenSource();
    async Task Emit(string line)
    {
        await outputLock.WaitAsync();
        try { await Console.Out.WriteLineAsync(line); await Console.Out.FlushAsync(); }
        finally { outputLock.Release(); }
    }
    var output = Task.Run(async () =>
    {
        while (await ReadLine(sshProcess.StandardOutput, CancellationToken.None) is string line) await Emit(line);
    });
    var errors = sshProcess.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError());
    var exit = sshProcess.WaitForExitAsync();
    var input = Task.Run(async () =>
    {
        try
        {
            while (await ReadLine(Console.In, lifetime.Token) is string line)
            {
                if (!keywordOnly)
                {
                    try
                    {
                        if (JsonNode.Parse(line) is JsonObject message && message["method"] is JsonValue method && method.TryGetValue<string>(out string? methodName) && methodName == "tools/call" &&
                            message["params"] is JsonObject parameters && parameters["name"] is JsonValue name && name.TryGetValue<string>(out string? toolName) && toolName == "duli_rag_search" &&
                            parameters["arguments"] is JsonObject arguments && arguments["queryVector"] is null && arguments["query"] is JsonValue queryValue && queryValue.TryGetValue<string>(out string? query) && !string.IsNullOrWhiteSpace(query))
                        {
                            JsonObject? vector = await QueryVector(pipeName, query);
                            if (vector is null)
                            {
                                if (message["id"] is JsonNode id) await Emit(new JsonObject { ["jsonrpc"] = "2.0", ["id"] = id.DeepClone(), ["result"] = new JsonObject {
                                    ["isError"] = true, ["content"] = new JsonArray(new JsonObject { ["type"] = "text", ["text"] = "RAG_EMBEDDING_UNAVAILABLE: 请启动独砺并检查本机 BGE；或显式选择 --keyword-only。" }) } }.ToJsonString());
                                continue;
                            }
                            arguments["queryVector"] = vector;
                            line = message.ToJsonString();
                        }
                    }
                    catch (JsonException) { }
                }
                await sshProcess.StandardInput.WriteLineAsync(line);
                await sshProcess.StandardInput.FlushAsync();
            }
        }
        catch (OperationCanceledException) { }
        catch (IOException) { }
    });
    if (await Task.WhenAny(input, exit) == input)
    {
        await input;
        sshProcess.StandardInput.Close();
        try { await exit.WaitAsync(TimeSpan.FromSeconds(5)); }
        catch (TimeoutException) { sshProcess.Kill(entireProcessTree: true); await exit; }
    }
    await output; await errors;
    lifetime.Cancel();
    if (sshProcess.ExitCode != 0) Environment.ExitCode = 1;
}

static async Task<JsonObject?> QueryVector(string pipeName, string query)
{
    try
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        using var client = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
        await client.ConnectAsync(3000, timeout.Token);
        using var reader = new StreamReader(client, Encoding.UTF8, false, 4096, leaveOpen: true);
        using var writer = new StreamWriter(client, new UTF8Encoding(false), 4096, leaveOpen: true) { AutoFlush = true };
        await writer.WriteLineAsync(new JsonObject { ["command"] = "rag.embed", ["query"] = query }.ToJsonString().AsMemory(), timeout.Token);
        string? line = await ReadLine(reader, timeout.Token);
        if (line is null || JsonNode.Parse(line) is not JsonObject result || result["ok"]?.GetValue<bool>() != true || result["data"] is not JsonObject data) return null;
        return new JsonObject { ["modelSha256"] = data["modelSha256"]?.DeepClone(), ["tokenizerSha256"] = data["tokenizerSha256"]?.DeepClone(), ["values"] = data["values"]?.DeepClone() };
    }
    catch (Exception error) when (error is IOException or TimeoutException or OperationCanceledException or JsonException or InvalidOperationException or UnauthorizedAccessException) { return null; }
}

static async Task Serve(string[] args)
{
    if (args.Length != 5 || args[1] != "--pipe" || !System.Text.RegularExpressions.Regex.IsMatch(args[2], "^duli-cli-[a-f0-9]{32}$") ||
        args[3] != "--parent" || !int.TryParse(args[4], out int parentId) || parentId <= 0)
        return;
    string pipeName = args[2];
    try
    {
        using var parent = Process.GetProcessById(parentId);
        using var lifetime = new CancellationTokenSource();
        parent.EnableRaisingEvents = true;
        parent.Exited += (_, _) => lifetime.Cancel();
        if (parent.HasExited) return;
        while (true)
        {
            using var server = new NamedPipeServerStream(pipeName, PipeDirection.InOut, 1, PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
            Console.WriteLine("{\"kind\":\"ready\"}");
            await server.WaitForConnectionAsync(lifetime.Token);
            bool forwarded = false;
            try
            {
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
                timeout.CancelAfter(TimeSpan.FromSeconds(35));
                using var reader = new StreamReader(server, Encoding.UTF8, false, 4096, leaveOpen: true);
                using var writer = new StreamWriter(server, new UTF8Encoding(false), 4096, leaveOpen: true) { AutoFlush = true };
                string? line = await ReadLine(reader, timeout.Token);
                if (line is null) continue;
                JsonNode? request = JsonNode.Parse(line);
                Console.WriteLine(new JsonObject { ["kind"] = "request", ["payload"] = request }.ToJsonString());
                forwarded = true;
                string? response = await ReadLine(Console.In, timeout.Token);
                if (response is null) return;
                await writer.WriteLineAsync(response.AsMemory(), timeout.Token);
            }
            catch (Exception error) when (error is IOException or JsonException or InvalidOperationException or OperationCanceledException)
            {
                // A disconnected client or malformed input must not expose request data in logs.
                // Do not let a late parent response be mistaken for the next client's result.
                if (forwarded) return;
            }
        }
    }
    catch (Exception error) when (error is IOException or UnauthorizedAccessException or PlatformNotSupportedException or OperationCanceledException or ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception)
    {
        Environment.ExitCode = 1;
    }
}
