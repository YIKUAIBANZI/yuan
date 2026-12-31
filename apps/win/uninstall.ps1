# 卸载元：设置 › 应用 里点卸载跑的就是它。记忆、聊天和密钥不删，最后说在哪。
param([switch]$Pause)
$ErrorActionPreference = 'Stop'
$app = Join-Path $env:LOCALAPPDATA 'Programs\Yuan'
# 要删的目录不能是自己的当前目录。
Set-Location $env:USERPROFILE
[Environment]::CurrentDirectory = $env:USERPROFILE
$data = @("$env:USERPROFILE\yuan-data")
if ($env:YUAN_DATA_DIR) { $data += $env:YUAN_DATA_DIR }

# 和 install.ps1 里的一样：要么整个挪走，要么一点没动，不会删到一半剩个跑不起来的。
function Move-Tree($from, $to) {
  for ($i = 0; ; $i++) {
    try { [IO.Directory]::Move($from, $to); return }
    catch { if ($i -ge 20) { throw "$from 里有文件正被别的程序开着，关掉它再来（$($_.Exception.GetBaseException().Message)）" }; Start-Sleep -Milliseconds 500 }
  }
}
function Say($text) { Write-Host "· $text" }
function Get-Running { @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith("$app\", 'OrdinalIgnoreCase') }) }

try {
  foreach ($core in Get-Running | Where-Object { $_.CommandLine -match 'yuan\.mjs"?\s.*\b(re)?start\b' }) {
    Say '停下正在跑的元'
    $where = if ($core.CommandLine -match '--data-dir (?:"([^"]+)"|(\S+))') { '--data-dir', "$($Matches[1])$($Matches[2])" } else { @() }
    if ($where) { $data += $where[1] }
    & "$app\yuan.cmd" @where stop | Out-Host
  }
  for ($i = 0; $i -lt 20 -and (Get-Running); $i++) { Start-Sleep -Milliseconds 500 }
  $left = Get-Running
  if ($left) { throw "元还有程序没退：$(($left | ForEach-Object { "$($_.Name)（$($_.ProcessId)）" }) -join '、')。关掉它们再卸" }

  if (Test-Path -LiteralPath "$app.old") { Remove-Item -LiteralPath "$app.old" -Recurse -Force }
  Move-Tree $app "$app.old"
  Say '去掉开机自启、开始菜单和命令'
  $run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
  foreach ($name in (Get-Item $run).Property | Where-Object { $_ -match '^Yuan(-[0-9a-f]{12})?$' }) {
    # 从源码跑的元也写在这里，只去掉指着这份的。
    if ((Get-ItemProperty $run).$name -notmatch '""([^"]+)"' -or -not (Test-Path -LiteralPath $Matches[1])) { continue }
    $script = $Matches[1]
    if (-not (Get-Content -LiteralPath $script -Raw -Encoding UTF8).ToLower().Contains("$app\".Replace('%', '%%').ToLower())) { continue }
    Remove-ItemProperty $run $name
    $data += Split-Path (Split-Path $script)
  }
  $link = Join-Path ([Environment]::GetFolderPath('Programs')) '元.lnk'
  if (Test-Path -LiteralPath $link) { Remove-Item -LiteralPath $link }
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
  $path = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
  $rest = ($path -split ';' | Where-Object { $_ -ne "$app\bin" }) -join ';'
  if ($rest -ne $path) {
    if ($rest) { $key.SetValue('Path', $rest, $key.GetValueKind('Path')) } else { $key.DeleteValue('Path') }
    [Environment]::SetEnvironmentVariable('YuanInstall', $null, 'User') # 只为告诉别的程序环境变量变了
  }

  Say '删掉程序'
  Remove-Item -LiteralPath "$app.old" -Recurse -Force
  $entry = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Yuan'
  if (Test-Path $entry) { Remove-Item $entry -Recurse }

  Write-Host '元卸掉了。'
  $kept = @($data + "$env:LOCALAPPDATA\Yuan" | Where-Object { Test-Path -LiteralPath $_ } | Sort-Object -Unique)
  if ($kept) { Write-Host "记忆、聊天和密钥还留着，再装就接着用；不要了自己删：`n  $($kept -join "`n  ")" }
} catch {
  Write-Host "没卸完：$($_.Exception.Message)" -ForegroundColor Red
  Write-Host "$($_.InvocationInfo.PositionMessage)" -ForegroundColor DarkGray
  $failed = $true
}
if ($Pause) { Read-Host '按回车关闭' | Out-Null }
if ($failed) { exit 1 }
