# Installs the last QuickCut release, then runs a Clipster installer over it, the way the
# app's updater does and the way a person does, and checks that one working app is left.
# Only for a throwaway Windows machine (CI): it installs and uninstalls the real app.
#
#   pwsh test/windows/installer-upgrade.ps1 <QuickCut setup> <Clipster setup>
param([Parameter(Mandatory)][string]$Old, [Parameter(Mandatory)][string]$New)
$ErrorActionPreference = 'Stop'

$uninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$maker = 'HKCU:\Software\Noah Hendrickson'
$oldDir = "$env:LOCALAPPDATA\QuickCut"
$newDir = "$env:LOCALAPPDATA\Clipster"
$folders = [Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop')
$data = "$env:LOCALAPPDATA\com.quickcut.app"
$script:failed = 0

function Check($what, $ok) {
  if ($ok) { Write-Host "  ok    $what" } else { Write-Host "  FAIL  $what"; $script:failed++ }
}
function Run($exe, $arguments) {
  $p = Start-Process $exe -ArgumentList $arguments -PassThru
  if (-not $p.WaitForExit(120000)) { $p.Kill(); throw "$exe $arguments did not finish" }
  if ($p.ExitCode -ne 0) { throw "$exe $arguments exited with $($p.ExitCode)" }
}
function Target($lnk) { (New-Object -ComObject WScript.Shell).CreateShortcut($lnk).TargetPath }
function CheckInstalled($dir) {
  $exe = "$dir\quickcut.exe"
  Check 'the app is Clipster' ((Test-Path $exe) -and (Get-Item $exe).VersionInfo.ProductName -eq 'Clipster')
  Check 'Windows lists Clipster' ((Get-ItemProperty "$uninstall\Clipster" -ErrorAction Ignore).DisplayName -eq 'Clipster')
  Check 'Windows no longer lists QuickCut' (-not (Test-Path "$uninstall\QuickCut"))
  Check 'the next update goes to the same folder' ((Get-ItemProperty "$maker\Clipster" -ErrorAction Ignore).'(default)' -eq $dir)
  foreach ($f in $folders) {
    Check "shortcut in $f" ((Test-Path "$f\Clipster.lnk") -and (Target "$f\Clipster.lnk") -eq $exe)
    Check "no QuickCut shortcut in $f" (-not (Test-Path "$f\QuickCut.lnk"))
  }
}
function Remove-Clipster($dir) {
  Get-Process quickcut -ErrorAction Ignore | Stop-Process -Force
  Run "$dir\uninstall.exe" "/S _?=$dir" # _?= makes it wait, but leaves uninstall.exe itself
  Remove-Item $dir -Recurse -Force
  Check 'uninstalling removes it from Windows' (-not (Test-Path "$uninstall\Clipster"))
  foreach ($f in $folders) { Check "uninstalling removes the shortcut in $f" (-not (Test-Path "$f\Clipster.lnk")) }
  Remove-Item "$maker\Clipster" -Recurse -ErrorAction Ignore # the remembered folder
}

foreach ($mode in @{ name = 'Update from inside QuickCut'; arguments = '/P /R /UPDATE /ARGS' }, @{ name = 'Clipster installer run over QuickCut'; arguments = '/S' }) {
  Write-Host "`n$($mode.name)"
  Run $Old '/S'
  Check 'QuickCut is installed' ((Test-Path "$oldDir\quickcut.exe") -and (Test-Path "$uninstall\QuickCut"))
  foreach ($f in $folders) { Check "QuickCut shortcut in $f" (Test-Path "$f\QuickCut.lnk") }
  New-Item $data -ItemType Directory -Force | Out-Null
  Set-Content "$data\kept.txt" 'settings'

  Run $New $mode.arguments
  CheckInstalled $oldDir
  Check 'no second copy' (-not (Test-Path $newDir))
  Check 'settings are kept' (Test-Path "$data\kept.txt")
  if ($mode.arguments -match '/R') {
    Start-Sleep 5
    Check 'Clipster restarts after the update' ((Get-Process quickcut -ErrorAction Ignore).Path -contains "$oldDir\quickcut.exe")
    Run $New $mode.arguments
    Write-Host '  and one more update, Clipster to Clipster'
    CheckInstalled $oldDir
  }
  Remove-Clipster $oldDir
}

Write-Host "`nFirst install, no QuickCut"
Run $New '/S'
CheckInstalled $newDir
Remove-Clipster $newDir

if ($script:failed) { throw "$($script:failed) checks failed" }
Write-Host "`nAll checks passed"
