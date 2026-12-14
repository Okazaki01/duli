using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

// TEST ONLY: local CNG custody, not a production KMS/HSM or independent fault domain.
var bootstrap = JsonSerializer.Deserialize<Bootstrap>(Convert.FromBase64String(Console.ReadLine() ?? "")) ?? throw new Exception("BOOTSTRAP_REQUIRED");
if (bootstrap.Mode != "TEST-CNG" || bootstrap.Token.Length < 40 || !Path.IsPathFullyQualified(bootstrap.Directory))
    throw new Exception("TEST_BOOTSTRAP_REQUIRED");
Directory.CreateDirectory(bootstrap.Directory);
var statePath = Path.Combine(bootstrap.Directory, "key-state.json");
var auditPath = Path.Combine(bootstrap.Directory, "audit.jsonl");
var state = File.Exists(statePath) ? JsonSerializer.Deserialize<KeyState>(File.ReadAllText(statePath))! : new KeyState();
var sync = new object();
string fault="none";
void Persist() { var file = statePath + ".tmp"; File.WriteAllText(file, JsonSerializer.Serialize(state)); File.Move(file, statePath, true); }
void Audit(string action, string version) => File.AppendAllText(auditPath, JsonSerializer.Serialize(new { action, version, at = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), mode = "TEST-CNG" }) + "\n");
void Rotate()
{
    var version = Guid.NewGuid().ToString();
    var name = "DULI-TEST-KMS-" + version;
    using var key = CngKey.Create(CngAlgorithm.Rsa, name, new CngKeyCreationParameters {
        ExportPolicy = CngExportPolicies.None, KeyUsage = CngKeyUsages.Decryption,
        Parameters = { new CngProperty("Length", BitConverter.GetBytes(3072), CngPropertyOptions.None) }
    });
    state.Keys.Add(version, name); state.Current = version; Persist(); Audit("ROTATE", version);
}
if (state.Current == "") Rotate();
if (state.Signing == "") {
    state.Signing = "DULI-TEST-SIGN-" + Guid.NewGuid();
    using var signing = CngKey.Create(CngAlgorithm.Rsa,state.Signing,new CngKeyCreationParameters {
        ExportPolicy=CngExportPolicies.None,KeyUsage=CngKeyUsages.Signing,
        Parameters={new CngProperty("Length",BitConverter.GetBytes(3072),CngPropertyOptions.None)}
    });
    Persist();
}
byte[] Unwrap(string blob, string version, string context)
{
    if (state.Disabled.Contains(version) || !state.Keys.TryGetValue(version, out var name)) throw new CryptographicException();
    using var key = CngKey.Open(name); using var rsa = new RSACng(key);
    var plain = rsa.Decrypt(Convert.FromBase64String(blob), RSAEncryptionPadding.OaepSHA256);
    try {
        if(plain.Length!=64||!CryptographicOperations.FixedTimeEquals(plain.AsSpan(0,32),SHA256.HashData(Encoding.UTF8.GetBytes(context))))throw new CryptographicException();
        return plain.AsSpan(32,32).ToArray();
    } finally { CryptographicOperations.ZeroMemory(plain); }
}
object Wrap(byte[] root, string context)
{
    using var key = CngKey.Open(state.Keys[state.Current]); using var rsa = new RSACng(key);
    if(state.Disabled.Contains(state.Current))throw new CryptographicException();
    var plain=new byte[64];SHA256.HashData(Encoding.UTF8.GetBytes(context)).CopyTo(plain,0);root.CopyTo(plain,32);
    try { return new { blob = Convert.ToBase64String(rsa.Encrypt(plain, RSAEncryptionPadding.OaepSHA256)), version = state.Current, mode = "TEST-CNG" }; }
    finally { CryptographicOperations.ZeroMemory(plain); }
}
var builder = WebApplication.CreateBuilder(Array.Empty<string>());
builder.Logging.ClearProviders();
builder.WebHost.UseUrls("http://127.0.0.1:" + bootstrap.Port);
builder.WebHost.ConfigureKestrel(server => server.Limits.MaxRequestBodySize = 8192);
var app = builder.Build();
app.Use(async (ctx, next) => {
    if (ctx.Request.Headers.Authorization != "Bearer " + bootstrap.Token) { ctx.Response.StatusCode = 403; return; }
    ctx.Response.Headers.CacheControl = "no-store";
    try { await next(); }
    catch { ctx.Response.StatusCode = 503; await ctx.Response.WriteAsJsonAsync(new { code = "KMS_OPERATION_REJECTED", mode = "TEST-CNG" }); }
});
app.MapPost("/{operation}", async (HttpContext ctx, string operation) => {
    var arguments = await JsonSerializer.DeserializeAsync<string[]>(ctx.Request.Body) ?? throw new Exception();
    if (arguments.Length > 3 || arguments.Any(value => value.Length > 8192)) throw new Exception();
    lock (sync) {
        if(operation=="fault"&&arguments.Length==1&&new[]{"none","unavailable","wrong-key","drop-generate"}.Contains(arguments[0])){fault=arguments[0];return Results.Json(new{mode="TEST-CNG"});}
        if(fault=="unavailable")return Results.StatusCode(503);
        if (operation == "health" && arguments.Length == 0) return Results.Json(new { mode = "TEST-CNG", version = state.Current });
        if(operation=="guard-properties"&&arguments.Length==0){
            using var key=CngKey.Open(state.Keys[state.Current]);using var rsa=new RSACng(key);bool exportable;
            try{var exported=rsa.ExportPkcs8PrivateKey();CryptographicOperations.ZeroMemory(exported);exportable=true;}catch(CryptographicException){exportable=false;}
            return Results.Json(new{mode="TEST-CNG",nonExportable=!exportable,hardwareBacked=false});
        }
        if (operation == "signing-key" && arguments.Length == 0) {
            using var key=CngKey.Open(state.Signing);using var signer=new RSACng(key);
            return Results.Json(new {mode="TEST-CNG",publicKey=signer.ExportSubjectPublicKeyInfoPem()});
        }
        if (operation == "sign" && arguments.Length == 1) {
            using var key=CngKey.Open(state.Signing);using var signer=new RSACng(key);
            return Results.Json(new {mode="TEST-CNG",signature=Convert.ToBase64String(signer.SignData(Convert.FromBase64String(arguments[0]),HashAlgorithmName.SHA256,RSASignaturePadding.Pss))});
        }
        if (operation == "generate" && arguments.Length == 1) {
            var root = RandomNumberGenerator.GetBytes(32);
            try { var result = Wrap(root, arguments[0]); Audit("GENERATE", state.Current);if(fault=="drop-generate"){ctx.Abort();return Results.Empty;} return Results.Json(result); }
            finally { CryptographicOperations.ZeroMemory(root); }
        }
        if ((operation == "unwrap" || operation == "rewrap") && arguments.Length == 3) {
            var root = Unwrap(arguments[0], arguments[1], arguments[2]);
            try {
                Audit(operation.ToUpperInvariant(), arguments[1]);
                return operation == "unwrap" ? Results.Json(new { key = Convert.ToBase64String(fault=="wrong-key"?RandomNumberGenerator.GetBytes(32):root), mode = "TEST-CNG" }) : Results.Json(Wrap(root, arguments[2]));
            } finally { CryptographicOperations.ZeroMemory(root); }
        }
        if (operation == "rotate" && arguments.Length == 0) { Rotate(); return Results.Json(new { version = state.Current, mode = "TEST-CNG" }); }
        if (operation == "disable" && arguments.Length == 1 && state.Keys.ContainsKey(arguments[0])) { state.Disabled.Add(arguments[0]); Persist(); Audit("DISABLE", arguments[0]); return Results.Json(new { mode = "TEST-CNG" }); }
        if (operation == "destroy-test-keys" && arguments.Length == 0) {
            foreach (var name in state.Keys.Values) { if (CngKey.Exists(name)) { using var key = CngKey.Open(name); key.Delete(); } }
            if(CngKey.Exists(state.Signing)){using var key=CngKey.Open(state.Signing);key.Delete();}
            return Results.Json(new { mode = "TEST-CNG" });
        }
        return Results.BadRequest(new { code = "KMS_REQUEST_REJECTED", mode = "TEST-CNG" });
    }
});
await app.StartAsync();
Console.WriteLine(JsonSerializer.Serialize(new { ready = true, mode = "TEST-CNG", port = bootstrap.Port }));
await app.WaitForShutdownAsync();

record Bootstrap(string Mode, string Token, string Directory, int Port);
class KeyState { public string Current { get; set; } = ""; public string Signing {get;set;}=""; public Dictionary<string,string> Keys { get; set; } = new(); public HashSet<string> Disabled { get; set; } = new(); }
