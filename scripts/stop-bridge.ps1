# Stop every bridge process for this checkout, then the supervisor loop.
# Order matters: the supervisor (run-bridge.cmd) restarts node after 5s, and a
# killed node leaves its PowerShell probe orphaned, so kill supervisors first.
$root = Split-Path -Parent $PSScriptRoot
$rootPattern = [regex]::Escape($root)
$lock = Join-Path $root "data\bridge.lock"

function Get-Targets {
  Get-CimInstance Win32_Process | Where-Object {
    if (-not $_.CommandLine) { return $false }
    # node runs as `node src\index.js` with the checkout as cwd, so the path is
    # not in its command line; the supervisor and the probe do carry it.
    $_.CommandLine -match "$rootPattern.*run-bridge\.cmd" -or
    $_.CommandLine -match "$rootPattern.*watcher\.ps1"
  }
}

$targets = Get-Targets
foreach ($p in $targets) {
  & taskkill.exe /f /t /pid $p.ProcessId 2>$null | Out-Null
}

if (Test-Path $lock) {
  $text = (Get-Content $lock -Raw).Trim()
  if ($text -match '^\d+$') { & taskkill.exe /f /t /pid $text 2>$null | Out-Null }
  Remove-Item $lock -Force -ErrorAction SilentlyContinue
}

Start-Sleep -Milliseconds 800

# probes whose node parent is gone
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object {
  $_.CommandLine -match 'watcher\.ps1' -and
  -not (Get-Process -Id $_.ParentProcessId -ErrorAction SilentlyContinue)
} | ForEach-Object { & taskkill.exe /f /pid $_.ProcessId 2>$null | Out-Null }

$left = Get-Targets
if ($left) {
  Write-Host "Still running: $($left.ProcessId -join ', ')"
} else {
  Write-Host "Bridge stopped."
}
