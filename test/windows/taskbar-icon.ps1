# Only for a throwaway Windows runner. The policy replaces the user's pins.
# Also cover the original icon left behind by the intermediate 1.6.0 build.
param([Parameter(Mandatory)][string]$Old, [Parameter(Mandatory)][string]$New, [string]$Between)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing

$product = if ((Split-Path $Old -Leaf) -like 'QuickCut_*') { 'QuickCut' } else { 'Clipster' }
$dir = "$env:LOCALAPPDATA\$product"
$pins = "$env:APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar"
$initial = if ($product -eq 'Clipster') { 'new' } else { 'old' }
$layout = "$env:TEMP\taskbar-layout.xml"
$shots = New-Item shots -ItemType Directory -Force

function Run($exe, $arguments) {
  $p = Start-Process $exe -ArgumentList $arguments -PassThru
  if (-not $p.WaitForExit(120000)) { $p.Kill(); throw "$exe $arguments did not finish" }
  if ($p.ExitCode -ne 0) { throw "$exe $arguments exited with $($p.ExitCode)" }
}
# 'old' (the yellow clip), 'new' (the lilac in the gradient) or 'none', from the taskbar's pixels.
function Get-TaskbarIcon($name) {
  $screen = [Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object Drawing.Bitmap $screen.Width, 48
  [Drawing.Graphics]::FromImage($bmp).CopyFromScreen(0, $screen.Height - 48, 0, 0, $bmp.Size)
  $bmp.Save("$shots\$name.png")
  $yellow = $lilac = 0
  for ($y = 0; $y -lt 48; $y++) {
    for ($x = 0; $x -lt $bmp.Width; $x++) {
      $c = $bmp.GetPixel($x, $y)
      if ($c.R -ge 240 -and $c.G -ge 170 -and $c.G -le 195 -and $c.B -le 40) { $yellow++ }
      if ($c.R -ge 195 -and $c.R -le 245 -and $c.G -ge 100 -and $c.G -le 160 -and $c.B -ge 205) { $lilac++ }
    }
  }
  if ($yellow -gt 5) { 'old' } elseif ($lilac -gt 5) { 'new' } else { 'none' }
}
function Wait-TaskbarIcon($want, $name) {
  for ($i = 0; $i -lt 20; $i++) {
    $icon = Get-TaskbarIcon $name
    if ($icon -eq $want) { Write-Host "  ok    $name"; return }
    Start-Sleep 3
  }
  throw "${name}: the taskbar shows the $icon icon, not the $want one (see the taskbar artifact)"
}
# Windows has no command to pin an app; a taskbar layout policy does it when Explorer starts.
function Set-Pin {
  @"
<?xml version="1.0" encoding="utf-8"?>
<LayoutModificationTemplate xmlns="http://schemas.microsoft.com/Start/2014/LayoutModification" xmlns:defaultlayout="http://schemas.microsoft.com/Start/2014/FullDefaultLayout" xmlns:taskbar="http://schemas.microsoft.com/Start/2014/TaskbarLayout" Version="1">
  <CustomTaskbarLayoutCollection PinListPlacement="Replace"><defaultlayout:TaskbarLayout><taskbar:TaskbarPinList>
    <taskbar:DesktopApp DesktopApplicationLinkPath="%APPDATA%\Microsoft\Windows\Start Menu\Programs\$product.lnk" />
  </taskbar:TaskbarPinList></defaultlayout:TaskbarLayout></CustomTaskbarLayoutCollection>
</LayoutModificationTemplate>
"@ | Set-Content $layout
  foreach ($root in 'HKCU:', 'HKLM:') {
    $key = "$root\Software\Policies\Microsoft\Windows\Explorer"
    New-Item $key -Force | Out-Null
    Set-ItemProperty $key StartLayoutFile $layout -Type ExpandString
    Set-ItemProperty $key LockedStartLayout 1 -Type DWord
  }
  Get-Process explorer -ErrorAction Ignore | Stop-Process -Force
  Start-Sleep 5
  if (-not (Get-Process explorer -ErrorAction Ignore)) { Start-Process explorer }
}

$paths = @(@{ name = "from-$product"; setups = @($New) })
if ($Between) { $paths += @{ name = 'by-way-of-1.6.0'; setups = @($Between, $New) } }
foreach ($path in $paths) {
  Write-Host "`n$($path.name)"
  Run $Old '/S'
  Set-Pin
  Wait-TaskbarIcon $initial "$($path.name)-pinned"
  $shell = New-Object -ComObject WScript.Shell
  $links = @(Get-ChildItem $pins -Filter '*.lnk' | Where-Object {
    $shell.CreateShortcut($_.FullName).TargetPath -eq "$dir\quickcut.exe"
  })
  if (!$links.Count) { throw 'No taskbar link to the original app' }
  Start-Process "$dir\quickcut.exe"
  Start-Sleep 8
  foreach ($setup in $path.setups) { Run $setup '/P /R /UPDATE /ARGS'; Start-Sleep 8 }
  if (Test-Path "$dir\quickcut.exe") { throw 'Old executable left behind' }
  if ((Get-Process clipster).Path -notcontains "$dir\clipster.exe") { throw 'Update did not restart Clipster' }
  Wait-TaskbarIcon 'new' "$($path.name)-updated"
  Get-Process clipster | Stop-Process -Force
  Start-Sleep 3
  Wait-TaskbarIcon 'new' "$($path.name)-closed"
  foreach ($link in $links) {
    if ($shell.CreateShortcut($link.FullName).TargetPath -ne "$dir\clipster.exe") { throw "Stale pin $link" }
  }
  Start-Process $links[0].FullName
  Start-Sleep 5
  if ((Get-Process clipster).Path -notcontains "$dir\clipster.exe") { throw 'Pin did not launch Clipster' }
  Get-Process clipster | Stop-Process -Force
  Start-Sleep 2
  Run "$dir\uninstall.exe" "/S _?=$dir"
  Remove-Item $dir -Recurse -Force
  Remove-Item 'HKCU:\Software\Noah Hendrickson\Clipster' -Recurse -ErrorAction Ignore
}
Write-Host "`nAll checks passed"
