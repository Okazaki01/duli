import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const runFile = promisify(execFile);
const taskRoot = resolve("work/tasks/duli-p1311-r3");

const findWindowScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
$targetPid = [int]$env:R2_NATIVE_PID
$condition = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ProcessIdProperty,
  $targetPid
)
$window = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst(
  [System.Windows.Automation.TreeScope]::Children,
  $condition
)
if ($null -eq $window) { 'ABSENT' } else { 'PRESENT' }
`;

const invokeButtonScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
$targetPid = [int]$env:R2_NATIVE_PID
$windowCondition = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ProcessIdProperty,
  $targetPid
)
$windows = [System.Windows.Automation.AutomationElement]::RootElement.FindAll(
  [System.Windows.Automation.TreeScope]::Children,
  $windowCondition
)
if ($windows.Count -eq 0) { throw 'NATIVE_WINDOW_MISSING' }
$buttonCondition = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::AutomationIdProperty,
  $env:R2_NATIVE_AUTOMATION_ID
)
$foundButton = $false
foreach ($window in $windows) {
  $button = $window.FindFirst(
    [System.Windows.Automation.TreeScope]::Descendants,
    $buttonCondition
  )
  if ($null -eq $button) { continue }
  $foundButton = $true
  $pattern = $null
  if (-not $button.TryGetCurrentPattern(
    [System.Windows.Automation.InvokePattern]::Pattern,
    [ref]$pattern
  )) { continue }
  $pattern.Invoke()
  'INVOKED'
  return
}
if ($foundButton) { throw 'NATIVE_BUTTON_NOT_INVOKABLE' }
throw 'NATIVE_BUTTON_MISSING'
`;

const setPasswordScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
$targetPid = [int]$env:R2_NATIVE_PID
$windowCondition = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ProcessIdProperty,
  $targetPid
)
$windows = [System.Windows.Automation.AutomationElement]::RootElement.FindAll(
  [System.Windows.Automation.TreeScope]::Children,
  $windowCondition
)
if ($windows.Count -eq 0) { throw 'NATIVE_WINDOW_MISSING' }
$targetCondition = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::AutomationIdProperty,
  $env:R2_NATIVE_AUTOMATION_ID
)
$foundTarget = $false
foreach ($window in $windows) {
  $target = $window.FindFirst(
    [System.Windows.Automation.TreeScope]::Descendants,
    $targetCondition
  )
  if ($null -eq $target) { continue }
  $foundTarget = $true
  $pattern = $null
  if (-not $target.TryGetCurrentPattern(
    [System.Windows.Automation.ValuePattern]::Pattern,
    [ref]$pattern
  )) { continue }
  try {
    $pattern.SetValue($env:R2_NATIVE_PASSWORD)
  } catch {
    throw 'NATIVE_PASSWORD_VALUE_SET_FAILED'
  }
  'PASSWORD_SET'
  return
}
if ($foundTarget) { throw 'NATIVE_PASSWORD_VALUE_PATTERN_UNSUPPORTED' }
throw 'NATIVE_PASSWORD_CONTROL_MISSING'
`;

const captureScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class R2WindowCapture {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }
    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    public static IntPtr FindVisibleWindow(int targetPid) {
        IntPtr selected = IntPtr.Zero;
        long largest = 0;
        EnumWindows((hwnd, _) => {
            uint owner;
            GetWindowThreadProcessId(hwnd, out owner);
            if (owner != (uint)targetPid || !IsWindowVisible(hwnd)) return true;
            RECT rect;
            if (!GetWindowRect(hwnd, out rect)) return true;
            long width = (long)rect.Right - rect.Left;
            long height = (long)rect.Bottom - rect.Top;
            long area = width * height;
            if (width > 0 && height > 0 && area > largest) {
                largest = area;
                selected = hwnd;
            }
            return true;
        }, IntPtr.Zero);
        return selected;
    }
}
'@
$targetPid = [int]$env:R2_NATIVE_PID
$hwnd = [R2WindowCapture]::FindVisibleWindow($targetPid)
if ($hwnd -eq [IntPtr]::Zero) { throw 'NATIVE_WINDOW_MISSING' }
$rect = New-Object R2WindowCapture+RECT
if (-not [R2WindowCapture]::GetWindowRect($hwnd, [ref]$rect)) { throw 'WINDOW_RECT_UNAVAILABLE' }
$bounds = [System.Drawing.Rectangle]::FromLTRB($rect.Left, $rect.Top, $rect.Right, $rect.Bottom)
if ($bounds.Width -le 0 -or $bounds.Height -le 0) { throw 'WINDOW_RECT_EMPTY' }
$virtual = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bounds = [System.Drawing.Rectangle]::Intersect($bounds, $virtual)
if ($bounds.Width -le 0 -or $bounds.Height -le 0) { throw 'WINDOW_OFFSCREEN' }
$bitmap = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
try {
  $graphics.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bounds.Size, [System.Drawing.CopyPixelOperation]::SourceCopy)
  $bitmap.Save($env:R2_NATIVE_CAPTURE_PATH, [System.Drawing.Imaging.ImageFormat]::Png)
} finally {
  $graphics.Dispose()
  $bitmap.Dispose()
}
$saved = Get-Item -LiteralPath $env:R2_NATIVE_CAPTURE_PATH
'CAPTURED width={0} height={1} bytes={2}' -f $bounds.Width, $bounds.Height, $saved.Length
`;

function validatePid(pid) {
  assert.ok(
    Number.isSafeInteger(pid) && pid > 0,
    "PID_MUST_BE_POSITIVE_INTEGER",
  );
}

async function runPowerShell(script, pid, extraEnv = {}) {
  validatePid(pid);
  const { stdout } = await runFile(
    "powershell.exe",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    {
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, R2_NATIVE_PID: String(pid), ...extraEnv },
    },
  );
  return stdout.trim();
}

/** Invoke one UI Automation button belonging to the specified process. */
export async function invokeNativeButton(pid, automationId) {
  validatePid(pid);
  assert.equal(typeof automationId, "string", "AUTOMATION_ID_MUST_BE_STRING");
  assert.ok(
    automationId.length > 0 && automationId.length <= 256,
    "AUTOMATION_ID_INVALID",
  );
  const output = await runPowerShell(invokeButtonScript, pid, {
    R2_NATIVE_AUTOMATION_ID: automationId,
  });
  assert.equal(output, "INVOKED", "NATIVE_BUTTON_INVOKE_FAILED");
  return true;
}

/** Set one synthetic registration code through UIA ValuePattern only. */
export async function setNativePassword(pid, automationId, value) {
  validatePid(pid);
  assert.equal(typeof automationId, "string", "AUTOMATION_ID_MUST_BE_STRING");
  assert.ok(
    automationId.length > 0 && automationId.length <= 256,
    "AUTOMATION_ID_INVALID",
  );
  assert.equal(typeof value, "string", "PASSWORD_VALUE_MUST_BE_STRING");
  assert.match(
    value,
    /^[a-f0-9]{64}$/,
    "PASSWORD_VALUE_MUST_BE_SYNTHETIC_64HEX",
  );
  const output = await runPowerShell(setPasswordScript, pid, {
    R2_NATIVE_AUTOMATION_ID: automationId,
    R2_NATIVE_PASSWORD: value,
  });
  assert.equal(output, "PASSWORD_SET", "NATIVE_PASSWORD_SET_FAILED");
  return true;
}

/** Return whether that PID currently owns a top-level UI Automation window. */
export async function nativeWindowPresent(pid) {
  const output = await runPowerShell(findWindowScript, pid);
  assert.ok(
    output === "PRESENT" || output === "ABSENT",
    "NATIVE_WINDOW_QUERY_FAILED",
  );
  return output === "PRESENT";
}
export async function selectNativePart(pid, label) {
  validatePid(pid);
  assert.equal(typeof label, "string");
  assert.ok(label.length > 0 && label.length <= 128);
  const script = String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient
$condition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty,[int]$env:R2_NATIVE_PID)
$windows=[System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children,$condition)
$comboCondition=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::ComboBox)
$combo=$null
foreach($window in $windows){$combo=$window.FindFirst([System.Windows.Automation.TreeScope]::Descendants,$comboCondition);if($combo){break}}
if(!$combo){throw 'NATIVE_COMBO_MISSING'}
$combo.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Expand()
$name=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty,$env:R3_NATIVE_PART)
$windows=[System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children,$condition)
foreach($window in $windows){$items=$window.FindAll([System.Windows.Automation.TreeScope]::Descendants,$name);foreach($item in $items){$selection=$null;if($item.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern,[ref]$selection)){$selection.Select();$combo.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Collapse();'SELECTED';return}}}
throw 'NATIVE_PART_MISSING'
`;
  assert.equal(
    await runPowerShell(script, pid, { R3_NATIVE_PART: label }),
    "SELECTED",
  );
}

async function validateCapturePath(path) {
  assert.equal(typeof path, "string", "CAPTURE_PATH_MUST_BE_STRING");
  assert.ok(path.length > 0 && !path.includes("\0"), "CAPTURE_PATH_INVALID");
  const absolutePath = resolve(path);
  assert.ok(isAbsolute(absolutePath), "CAPTURE_PATH_MUST_BE_ABSOLUTE");

  const allowedRoot = await realpath(taskRoot);
  const parentPath = await realpath(dirname(absolutePath));
  const rootRelative = relative(allowedRoot, parentPath);
  assert.ok(
    rootRelative === "" ||
      (!rootRelative.startsWith(`..${sep}`) &&
        rootRelative !== ".." &&
        !isAbsolute(rootRelative)),
    "CAPTURE_PATH_OUTSIDE_TASK_WORKSPACE",
  );
  try {
    const existing = await lstat(absolutePath);
    assert.ok(
      !existing.isSymbolicLink() && existing.isFile(),
      "CAPTURE_TARGET_NOT_REGULAR_FILE",
    );
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return absolutePath;
}

/** Capture the largest visible top-level window owned by pid as a PNG. */
export async function captureNativeWindow(pid, path) {
  validatePid(pid);
  const capturePath = await validateCapturePath(path);
  const output = await runPowerShell(captureScript, pid, {
    R2_NATIVE_CAPTURE_PATH: capturePath,
  });
  assert.match(
    output,
    /^CAPTURED width=\d+ height=\d+ bytes=\d+$/,
    "NATIVE_CAPTURE_FAILED",
  );
  const details = await stat(capturePath);
  assert.ok(details.isFile() && details.size > 0, "NATIVE_CAPTURE_EMPTY");
  return { path: capturePath, bytes: details.size, output };
}
