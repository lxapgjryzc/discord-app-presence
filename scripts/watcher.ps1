# Foreground window + idle probe. Prints one compact JSON line whenever the
# visible state changes (or once with -Once). Consumed by src/foreground.js.
param(
  [int]$IdleSeconds = 900,
  [int]$PollMs = 800,
  [switch]$Once,
  [switch]$All,
  [switch]$Check
)

$ErrorActionPreference = "Stop"
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class PresenceWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtrW(IntPtr hWnd, int index);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] public static extern IntPtr GetWindowLongW(IntPtr hWnd, int index);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out int value, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);

  [StructLayout(LayoutKind.Sequential)]
  public struct LASTINPUTINFO {
    public uint cbSize;
    public uint dwTime;
  }
}
"@

$GW_OWNER = 4
$GWL_EXSTYLE = -20
$WS_EX_TOOLWINDOW = 0x80
$WS_EX_APPWINDOW = 0x40000
$DWMWA_CLOAKED = 14

function Get-IdleMs {
  $info = New-Object PresenceWin32+LASTINPUTINFO
  $info.cbSize = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($info)
  if (-not [PresenceWin32]::GetLastInputInfo([ref]$info)) { return 0 }
  # both counters are 32-bit ticks; compare modulo 2^32 so uptime wrap-around is safe
  $diff = ([int64][Environment]::TickCount - [int64]$info.dwTime) % 4294967296
  if ($diff -lt 0) { $diff += 4294967296 }
  return $diff
}

function Get-ExStyle([IntPtr]$hwnd) {
  if ([IntPtr]::Size -eq 8) { return [int64][PresenceWin32]::GetWindowLongPtrW($hwnd, $GWL_EXSTYLE) }
  return [int64][PresenceWin32]::GetWindowLongW($hwnd, $GWL_EXSTYLE)
}

function Test-Cloaked([IntPtr]$hwnd) {
  $value = 0
  $hr = [PresenceWin32]::DwmGetWindowAttribute($hwnd, $DWMWA_CLOAKED, [ref]$value, 4)
  return ($hr -eq 0 -and $value -ne 0)
}

# Overlay / tray / utility windows (WS_EX_TOOLWINDOW without WS_EX_APPWINDOW) and
# cloaked windows (other virtual desktops, suspended UWP) are not "what you use".
function Test-RealWindow([IntPtr]$hwnd) {
  if ($hwnd -eq [IntPtr]::Zero) { return $false }
  $ex = Get-ExStyle $hwnd
  if (($ex -band $WS_EX_TOOLWINDOW) -ne 0 -and ($ex -band $WS_EX_APPWINDOW) -eq 0) { return $false }
  if (Test-Cloaked $hwnd) { return $false }
  return $true
}

function Get-Title([IntPtr]$hwnd) {
  $sb = New-Object System.Text.StringBuilder 1024
  [void][PresenceWin32]::GetWindowText($hwnd, $sb, $sb.Capacity)
  return $sb.ToString()
}

function Test-WindowTitle([IntPtr]$hwnd) {
  $title = Get-Title $hwnd
  if (-not $title) { return $false }
  if ($title -eq "Program Manager") { return $false }   # desktop
  return $true
}

# Walk owner links so a dialog/overlay belonging to an app still reports that app.
function Resolve-RealWindow {
  $hwnd = [PresenceWin32]::GetForegroundWindow()
  for ($i = 0; $i -lt 4 -and $hwnd -ne [IntPtr]::Zero; $i++) {
    if ((Test-RealWindow $hwnd) -and (Test-WindowTitle $hwnd)) { return $hwnd }
    $owner = [PresenceWin32]::GetWindow($hwnd, $GW_OWNER)
    if ($owner -eq [IntPtr]::Zero) { break }
    $hwnd = $owner
  }
  return [IntPtr]::Zero
}

# True when the user is looking at the desktop / nothing at all: no real app to show.
function Test-NoApp {
  $hwnd = [PresenceWin32]::GetForegroundWindow()
  if ($hwnd -eq [IntPtr]::Zero) { return $true }
  $sb = New-Object System.Text.StringBuilder 256
  [void][PresenceWin32]::GetClassName($hwnd, $sb, $sb.Capacity)
  return ($sb.ToString() -in @("Progman", "WorkerW", "Shell_TrayWnd"))
}

function Get-ProcessInfo([uint32]$procId) {
  $proc = $null
  try { $proc = Get-Process -Id $procId -ErrorAction Stop } catch { return $null }
  $desc = $null
  try { $desc = $proc.MainModule.FileDescription } catch { }
  if (-not $desc) { $desc = $proc.Description }
  if (-not $desc) { $desc = $proc.ProcessName }
  return [pscustomobject]@{
    exe  = $proc.ProcessName.ToLower() + ".exe"
    name = $desc
    proc = $proc
  }
}

function Get-CurrentSession {
  $hwnd = Resolve-RealWindow
  if ($hwnd -eq [IntPtr]::Zero) { return $null }

  [uint32]$procId = 0
  [void][PresenceWin32]::GetWindowThreadProcessId($hwnd, [ref]$procId)
  if ($procId -eq 0) { return $null }

  $info = Get-ProcessInfo $procId
  if (-not $info) { return $null }

  $title = Get-Title $hwnd

  # UWP / packaged apps are hosted by ApplicationFrameHost; the real app owns
  # the window handle, so look it up by MainWindowHandle instead.
  if ($info.exe -eq "applicationframehost.exe" -and -not $title) {
    $owner = Get-Process | Where-Object { $_.MainWindowHandle -eq $hwnd } | Select-Object -First 1
    if ($owner) {
      $info = Get-ProcessInfo ([uint32]$owner.Id)
      if (-not $info) { return $null }
      $title = $owner.MainWindowTitle
    }
  }
  if (-not $title) { $title = $info.proc.MainWindowTitle }

  $idleMs = Get-IdleMs
  return [pscustomobject]@{
    pid     = [int]$procId
    exe     = $info.exe
    name    = $info.name
    title   = $title
    away    = ($IdleSeconds -gt 0 -and $idleMs -ge ($IdleSeconds * 1000))
    idleMin = [int][math]::Floor($idleMs / 60000)
  }
}

function Get-VisibleWindows {
  $rows = New-Object System.Collections.ArrayList
  $callback = {
    param([IntPtr]$hwnd, [IntPtr]$lParam)
    if (-not [PresenceWin32]::IsWindowVisible($hwnd)) { return $true }
    $title = Get-Title $hwnd
    if (-not $title) { return $true }
    [uint32]$procId = 0
    [void][PresenceWin32]::GetWindowThreadProcessId($hwnd, [ref]$procId)
    $info = Get-ProcessInfo $procId
    if ($info) {
      [void]$rows.Add([pscustomobject]@{
        pid     = [int]$procId
        exe     = $info.exe
        name    = $info.name
        title   = $title
        overlay = -not (Test-RealWindow $hwnd)
        cloaked = Test-Cloaked $hwnd
      })
    }
    return $true
  }
  [void][PresenceWin32]::EnumWindows($callback, [IntPtr]::Zero)
  return $rows
}

function Write-Line($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 4))
}

if ($All) {
  Write-Line @(Get-VisibleWindows)
  exit 0
}

if ($Check) {
  $fg = [PresenceWin32]::GetForegroundWindow()
  $resolved = Resolve-RealWindow
  [uint32]$procId = 0
  if ($fg -ne [IntPtr]::Zero) { [void][PresenceWin32]::GetWindowThreadProcessId($fg, [ref]$procId) }
  $info = if ($procId -ne 0) { Get-ProcessInfo $procId } else { $null }
  Write-Line ([pscustomobject]@{
    foregroundHwnd = [int64]$fg
    exe            = if ($info) { $info.exe } else { $null }
    title          = if ($fg -ne [IntPtr]::Zero) { Get-Title $fg } else { "" }
    overlay        = -not (Test-RealWindow $fg)
    cloaked        = if ($fg -ne [IntPtr]::Zero) { Test-Cloaked $fg } else { $false }
    shown          = ($resolved -ne [IntPtr]::Zero)
    shownHwnd      = [int64]$resolved
  })
  exit 0
}

if ($Once) {
  $session = Get-CurrentSession
  if (-not $session) { exit 1 }
  Write-Line $session
  exit 0
}

$lastKey = $null
while ($true) {
  try {
    $session = Get-CurrentSession
    if ($session) {
      # idleMin only matters while away; otherwise it churns the output
      $idleTick = if ($session.away) { $session.idleMin } else { 0 }
      $key = "$($session.pid)|$($session.exe)|$($session.away)|$idleTick|$($session.title)"
      if ($key -ne $lastKey) {
        $lastKey = $key
        Write-Line $session
      }
    } elseif (Test-NoApp) {
      # looking at the desktop: nothing real to show, so clear the presence
      if ($lastKey -ne "none") {
        $lastKey = "none"
        Write-Line ([pscustomobject]@{ pid = 0 })
      }
    }
  } catch {
    [Console]::Error.WriteLine($_.Exception.Message)
  }
  Start-Sleep -Milliseconds $PollMs
}