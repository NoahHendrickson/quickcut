# Only for a throwaway Windows machine. Installs real releases and resets test profiles.
param([Parameter(Mandatory)][string]$Old, [Parameter(Mandatory)][string]$New)
$ErrorActionPreference = 'Stop'

$uninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$maker = 'HKCU:\Software\Noah Hendrickson'
$product = if ((Split-Path $Old -Leaf) -like 'QuickCut_*') { 'QuickCut' } else { 'Clipster' }
$oldDir = "$env:LOCALAPPDATA\$product"
$newDir = "$env:LOCALAPPDATA\Clipster"
$folders = [Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop')
$legacy = "$env:LOCALAPPDATA\com.quickcut.app"
$data = "$env:LOCALAPPDATA\com.clipster.app"
$openWith = 'HKCU:\Software\Classes\Applications\quickcut.exe\shell\open\command'
$script:failed = 0

function Check($what, $ok) {
  if ($ok) { Write-Host "  ok    $what" } else { Write-Host "  FAIL  $what"; $script:failed++ }
}
function Run($exe, $arguments) {
  $p = Start-Process $exe -ArgumentList $arguments -PassThru
  if (-not $p.WaitForExit(120000)) { $p.Kill(); throw "$exe $arguments did not finish" }
  if ($p.ExitCode -ne 0) { throw "$exe $arguments exited with $($p.ExitCode)" }
}
function Test-Profile($exe, $mode) {
  # WebView2 150+ ignores browser arguments from the environment on elevated
  # runners. Use only this executable's machine policy during the storage test.
  $policy = 'HKLM:\SOFTWARE\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
  $name = Split-Path $exe -Leaf
  if (!(Test-Path $policy)) { New-Item $policy -Force | Out-Null }
  $app = $null
  New-ItemProperty $policy -Name $name -PropertyType String -Value '--remote-debugging-port=9222' | Out-Null
  try {
    $app = Start-Process $exe -PassThru
    node "$PSScriptRoot/profile.mjs" $mode 9222
    if ($LASTEXITCODE) {
      $app.Refresh()
      throw "WebView storage check failed ($mode, $name, exited=$($app.HasExited), window=$($app.MainWindowTitle))"
    }
  } finally {
    Remove-ItemProperty $policy -Name $name
    if ($app -and !$app.HasExited) {
      $app.Refresh()
      $null = $app.CloseMainWindow()
      if (!$app.WaitForExit(10000)) { $app.Kill() }
    }
    Start-Sleep 2
  }
}
function Target($lnk) { (New-Object -ComObject WScript.Shell).CreateShortcut($lnk).TargetPath }
function CheckInstalled($dir) {
  $exe = "$dir\clipster.exe"
  Check 'the app is Clipster' ((Test-Path $exe) -and (Get-Item $exe).VersionInfo.ProductName -eq 'Clipster')
  Check 'no stale binary' (-not (Test-Path "$dir\quickcut.exe"))
  $entry = Get-ItemProperty "$uninstall\Clipster"
  Check 'Windows lists the new executable and uninstaller' ($entry.DisplayName -eq 'Clipster' -and
    $entry.MainBinaryName -eq 'clipster.exe' -and $entry.DisplayIcon.Trim('"') -eq $exe -and
    $entry.UninstallString.Trim('"') -eq "$dir\uninstall.exe")
  Check 'Windows no longer lists QuickCut' (-not (Test-Path "$uninstall\QuickCut"))
  Check 'the next update goes to the same folder' ((Get-ItemProperty "$maker\Clipster").'(default)' -eq $dir)
  foreach ($f in $folders) {
    Check "shortcut in $f" ((Test-Path "$f\Clipster.lnk") -and (Target "$f\Clipster.lnk") -eq $exe)
    Check "no QuickCut shortcut in $f" (-not (Test-Path "$f\QuickCut.lnk"))
  }
  $classes = 'HKCU:\Software\Classes'
  foreach ($ext in 'mp4','mov','mkv','m4v','webm') {
    $class = (Get-Item "$classes\.$ext").GetValue('')
    $command = (Get-Item "$classes\$class\shell\open\command").GetValue('')
    Check "open .$ext with the new binary" ($command -eq ('"{0}" "%1"' -f $exe))
  }
}
function Remove-Clipster($dir) {
  Run "$dir\uninstall.exe" "/S _?=$dir"
  Check 'uninstaller removes the app' (-not (Test-Path "$dir\clipster.exe"))
  Remove-Item $dir -Recurse -Force
  Check 'uninstalling removes it from Windows' (-not (Test-Path "$uninstall\Clipster"))
  foreach ($f in $folders) { Check "uninstalling removes the shortcut in $f" (-not (Test-Path "$f\Clipster.lnk")) }
  Remove-Item "$maker\Clipster" -Recurse -ErrorAction Ignore
}

if ((Test-Path $legacy) -or (Test-Path $data)) { throw 'Use a clean Windows runner' }
foreach ($mode in '/P /R /UPDATE /ARGS', '/S') {
  Write-Host "`nUpgrading $product with $mode"
  Run $Old '/S'
  Check 'original is installed' ((Test-Path "$oldDir\quickcut.exe") -and (Test-Path "$uninstall\$product"))
  foreach ($f in $folders) { Check "original shortcut in $f" (Test-Path "$f\$product.lnk") }
  Test-Profile "$oldDir\quickcut.exe" seed
  Set-Content "$legacy\kept.txt" 'settings'
  New-Item $openWith -Force -Value ('"{0}\quickcut.exe" "%1"' -f $oldDir) | Out-Null
  Run $New $mode
  CheckInstalled $oldDir
  if ($oldDir -ne $newDir) { Check 'no second copy' (-not (Test-Path $newDir)) }

  $exe = "$oldDir\clipster.exe"
  Check 'existing Open with choice works' ((Get-Item $openWith).GetValue('') -eq ('"{0}" "%1"' -f $exe))
  if ($mode -match '/R') {
    Start-Sleep 6
    $app = Get-Process clipster | Where-Object Path -eq $exe
    Check 'Clipster restarts after the update' ($app.MainWindowHandle -ne 0)
    $null = $app.CloseMainWindow()
    if (!$app.WaitForExit(10000)) { throw 'Restarted app did not close' }
    Start-Sleep 2
  }
  Test-Profile $exe migrated
  Check 'retains old data and copies it to the new location' ((Get-Content "$legacy\kept.txt") -eq 'settings' -and
    (Get-Content "$data\kept.txt") -eq 'settings')
  Run $New '/S /UPDATE'
  CheckInstalled $oldDir
  Test-Profile $exe again
  Remove-Clipster $oldDir
  Remove-Item $legacy,$data -Recurse -Force
}

Write-Host "`nFirst install"
Run $New '/S'
CheckInstalled $newDir
Remove-Clipster $newDir
if ($script:failed) { throw "$($script:failed) checks failed" }
Write-Host "`nAll checks passed"
