# Extract the icon of every app that has a visible window into PNG files.
# Output: icons/<app>.png (256px, falls back to smaller) + a JSON map on stdout.
param(
  [string]$OutDir = "icons",
  [int]$Size = 1024
)

$ErrorActionPreference = "Stop"
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
Add-Type -AssemblyName System.Drawing

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class IconExtract {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern uint PrivateExtractIcons(string file, int index, int cx, int cy, IntPtr[] icons, uint[] ids, uint count, uint flags);
  [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr hIcon);
}
"@

$root = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
if (-not [System.IO.Path]::IsPathRooted($OutDir)) { $OutDir = Join-Path $root $OutDir }
if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Path $OutDir | Out-Null }

function Get-IconPng([string]$exePath, [string]$outFile, [int]$size) {
  foreach ($try in @($size, 512, 256, 128, 64, 48, 32)) {
    $icons = New-Object IntPtr[] 1
    $ids = New-Object uint32[] 1
    $got = [IconExtract]::PrivateExtractIcons($exePath, 0, $try, $try, $icons, $ids, 1, 0)
    if ($got -eq 0 -or $icons[0] -eq [IntPtr]::Zero) { continue }
    try {
      $bmp = [System.Drawing.Bitmap]::FromHicon($icons[0])
      $bmp.Save($outFile, [System.Drawing.Imaging.ImageFormat]::Png)
      $bmp.Dispose()
      return $true
    } catch {
      continue
    } finally {
      [void][IconExtract]::DestroyIcon($icons[0])
    }
  }
  return $false
}

# Collect process ids that own a visible, titled window.
$seen = @{}
$rows = New-Object System.Collections.ArrayList
Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object {
  $name = $_.ProcessName.ToLower()
  if ($seen.ContainsKey($name)) { return }
  $path = $null
  try { $path = $_.Path } catch { }
  if (-not $path -or -not (Test-Path $path)) { return }
  $seen[$name] = $true
  $out = Join-Path $OutDir "$name.png"
  $ok = Get-IconPng $path $out $Size
  [void]$rows.Add([pscustomobject]@{
    exe  = "$name.exe"
    key  = $name
    path = if ($ok) { $out } else { $null }
    desc = try { $_.MainModule.FileDescription } catch { $null }
  })
}

[Console]::Out.WriteLine(($rows | ConvertTo-Json -Compress -Depth 3))
