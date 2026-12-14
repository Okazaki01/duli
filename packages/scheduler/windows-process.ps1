param([ValidateSet('snapshot','stop')][string]$Action,[int]$TargetPid,[string]$ExpectedBirth='')
$ErrorActionPreference='Stop'
if($TargetPid -lt 1 -or ($Action -eq 'stop' -and $ExpectedBirth -notmatch '^\d+$')){throw 'INVALID_PROCESS_IDENTITY'}
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DuliProcessHandle {
 [DllImport("kernel32.dll",SetLastError=true)] public static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
 [DllImport("kernel32.dll",SetLastError=true)] public static extern bool GetProcessTimes(IntPtr handle,out long created,out long ended,out long kernel,out long user);
 [DllImport("kernel32.dll",SetLastError=true)] public static extern uint WaitForSingleObject(IntPtr handle,uint ms);
 [DllImport("kernel32.dll",SetLastError=true)] public static extern bool TerminateProcess(IntPtr handle,uint code);
 [DllImport("kernel32.dll",SetLastError=true)] public static extern bool GetExitCodeProcess(IntPtr handle,out uint code);
 [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
}
"@
$access=0x101000
if($Action -eq 'stop'){$access=$access -bor 1}
$handle=[DuliProcessHandle]::OpenProcess($access,$false,$TargetPid)
if($handle -eq [IntPtr]::Zero){
 $err=[Runtime.InteropServices.Marshal]::GetLastWin32Error()
 if($Action -eq 'stop' -and $err -eq 87){@{status='stopped';action='native-process-absent';pid=$TargetPid;expectedBirth=$ExpectedBirth;nativeError=$err}|ConvertTo-Json -Compress;exit 0}
 throw 'PROCESS_HANDLE_UNAVAILABLE'
}
try{
 [long]$created=0;[long]$ended=0;[long]$kernel=0;[long]$user=0
 if(-not [DuliProcessHandle]::GetProcessTimes($handle,[ref]$created,[ref]$ended,[ref]$kernel,[ref]$user)){throw 'PROCESS_BIRTH_UNAVAILABLE'}
 if($Action -eq 'snapshot'){@{pid=$TargetPid;birth=$created.ToString()}|ConvertTo-Json -Compress;exit 0}
 if($created.ToString() -ne $ExpectedBirth){@{status='stopped';action='pid-reused-left-alone';pid=$TargetPid;birth=$created.ToString();expectedBirth=$ExpectedBirth}|ConvertTo-Json -Compress;exit 0}
 $wait=[DuliProcessHandle]::WaitForSingleObject($handle,0);$operation='native-exit-observed'
 if($wait -eq 258){if(-not [DuliProcessHandle]::TerminateProcess($handle,130)){throw 'PROCESS_TERMINATION_UNCONFIRMED'};$operation='native-termination';$wait=[DuliProcessHandle]::WaitForSingleObject($handle,5000)}
 [uint32]$exitCode=0;[void][DuliProcessHandle]::GetExitCodeProcess($handle,[ref]$exitCode)
 @{status=$(if($wait -eq 0){'stopped'}else{'unconfirmed'});action=$operation;pid=$TargetPid;birth=$created.ToString();expectedBirth=$ExpectedBirth;waitResult=$wait;exitCode=$exitCode}|ConvertTo-Json -Compress
}finally{[void][DuliProcessHandle]::CloseHandle($handle)}
