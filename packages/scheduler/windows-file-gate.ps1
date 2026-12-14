param([Parameter(Mandatory=$true)][string]$RequestBase64)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
$req=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($RequestBase64))|ConvertFrom-Json
Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
public static class DuliFileGate {
 [StructLayout(LayoutKind.Sequential)] public struct Info {public uint Attr,CL,CH,AL,AH,WL,WH,Volume,SizeHigh,SizeLow,Links,IndexHigh,IndexLow;}
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] public static extern IntPtr CreateFile(string name,uint access,uint share,IntPtr sec,uint creation,uint flags,IntPtr template);
 [DllImport("kernel32.dll",SetLastError=true)] public static extern bool GetFileInformationByHandle(IntPtr h,out Info info);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] public static extern uint GetFinalPathNameByHandle(IntPtr h,StringBuilder b,uint len,uint flags);
 [DllImport("kernel32.dll",SetLastError=true)] public static extern bool ReadFile(IntPtr h,byte[] b,uint len,out uint read,IntPtr over);
 [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
 public static string Final(IntPtr h){var b=new StringBuilder(32768);uint n=GetFinalPathNameByHandle(h,b,32768,0);if(n==0||n>=32768)throw new Exception("FILE_PATH_UNVERIFIED");string p=b.ToString();if(p.StartsWith(@"\\?\"))p=p.Substring(4);return p;}
 public static string Identity(Info i){return i.Volume+":"+i.IndexHigh+":"+i.IndexLow;}
 public static Info Describe(IntPtr h){Info i;if(!GetFileInformationByHandle(h,out i))throw new Exception("FILE_ID_UNVERIFIED");if((i.Attr&0x400)!=0)throw new Exception("REPARSE_POINT_REJECTED");return i;}
}
"@
$root=[string]$req.root
if($root -notmatch '^[A-Za-z]:\\' -or $root.StartsWith('\\')){throw 'ROOT_PATH_REJECTED'}
$h=[DuliFileGate]::CreateFile($root,0,1,[IntPtr]::Zero,3,0x02200000,[IntPtr]::Zero)
if($h -eq [IntPtr](-1)){throw 'ROOT_OPEN_REJECTED'}
try{
 $info=[DuliFileGate]::Describe($h);if(($info.Attr -band 0x10) -eq 0){throw 'ROOT_NOT_DIRECTORY'}
 $canonical=[DuliFileGate]::Final($h).TrimEnd('\');$identity=[DuliFileGate]::Identity($info)
 if(-not [StringComparer]::OrdinalIgnoreCase.Equals($root.TrimEnd('\'),$canonical)){throw 'ROOT_IDENTITY_CHANGED'}
 if($req.action -eq 'register'){@{path=$canonical;identity=$identity}|ConvertTo-Json -Compress;exit 0}
 if($req.action -ne 'read' -or $identity -ne $req.identity -or -not [StringComparer]::OrdinalIgnoreCase.Equals($root.TrimEnd('\'),$canonical)){throw 'ROOT_IDENTITY_CHANGED'}
 $relative=[string]$req.relative
 if($relative.StartsWith('/') -or $relative -match '[\\:\x00-\x1f%]' -or $relative.Length -gt 1024){throw 'PATH_REJECTED'}
 $segments=$relative.Split('/');foreach($part in $segments){if(!$part -or $part.StartsWith('.') -or $part -match '[. ]$' -or $part -match '^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])($|\.)' -or $part -match '^(vault\.(dpapi|key)|credentials(\.json)?|.*\.env|.*\.pem|.*\.key)$'){throw 'PATH_REJECTED'}}
 $path=$canonical+'\'+($relative.Replace('/','\'))
 $file=[DuliFileGate]::CreateFile($path,[uint32]2147483648,1,[IntPtr]::Zero,3,0x00200000,[IntPtr]::Zero)
 if($file -eq [IntPtr](-1)){throw 'FILE_OPEN_REJECTED'}
 try{
  if(-not [StringComparer]::OrdinalIgnoreCase.Equals([DuliFileGate]::Final($h).TrimEnd('\'),$canonical)){throw 'ROOT_IDENTITY_CHANGED'}
  $item=[DuliFileGate]::Describe($file);$final=[DuliFileGate]::Final($file)
  if(-not [StringComparer]::OrdinalIgnoreCase.Equals($final,$path) -or !$final.StartsWith($canonical+'\',[StringComparison]::OrdinalIgnoreCase) -or $item.Links -ne 1 -or ($item.Attr -band 0x10) -ne 0){throw 'FILE_IDENTITY_REJECTED'}
  $maxBytes=524288
  if($null -ne $req.maxBytes){
    [int64]$requested=0
    if(-not [int64]::TryParse([string]$req.maxBytes,[ref]$requested) -or $requested -lt 1 -or $requested -gt 67108864){throw 'TOOL_OUTPUT_LIMIT'}
    $maxBytes=$requested
  }
  if($item.SizeHigh -ne 0 -or $item.SizeLow -gt $maxBytes){throw 'TOOL_OUTPUT_LIMIT'}
  $bytes=New-Object byte[] ([int]$item.SizeLow);[uint32]$read=0
  if($bytes.Length -gt 0 -and (-not [DuliFileGate]::ReadFile($file,$bytes,$bytes.Length,[ref]$read,[IntPtr]::Zero) -or $read -ne $bytes.Length)){throw 'FILE_READ_UNVERIFIED'}
  @{content=[Convert]::ToBase64String($bytes);identity=[DuliFileGate]::Identity($item)}|ConvertTo-Json -Compress
 }finally{[void][DuliFileGate]::CloseHandle($file)}
}finally{[void][DuliFileGate]::CloseHandle($h)}

