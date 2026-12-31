# 装或升级元，只动当前用户，不要管理员。两种用法：
#   在 PowerShell 里粘一行：irm https://raw.githubusercontent.com/YIKUAIBANZI/yuan/main/apps/win/install.ps1 | iex
#   离线包：解压后双击「安装.cmd」；或者 install.ps1 -Zip <下载的 yuan-…-windows-x64.zip>
# 这个文件在仓库里不能带 BOM，不然上面那行跑不了；随包的那份由 release.mjs 加上。
param([string]$Zip, [switch]$NoOpen)

# 包一层：iex 是在主人自己的窗口里跑，变量和设置不留在那。
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $programs = Join-Path $env:LOCALAPPDATA 'Programs'
  $app = Join-Path $programs 'Yuan'
  $new = "$app.new"
  $old = "$app.old"
  $tmp = Join-Path $env:TEMP "yuan-install-$PID"

  function Say($text) { Write-Host "· $text" }

  # 和 core 找 Git 的地方一样（platform/windows/shell.ts）：要的是它带的 bash，光有 git.exe 不够。
  function Test-Git {
    $dirs = @($env:Path -split ';' | Where-Object { $_ -and (Test-Path -LiteralPath (Join-Path $_ 'git.exe')) } | ForEach-Object { Split-Path $_; Split-Path (Split-Path $_) })
    $dirs += "$env:ProgramFiles\Git", "$env:LOCALAPPDATA\Programs\Git"
    [bool]($dirs | Where-Object { $_ -and (Test-Path -LiteralPath (Join-Path $_ 'usr\bin\bash.exe')) })
  }

  function Get-Latest {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $release = Invoke-RestMethod 'https://api.github.com/repos/YIKUAIBANZI/yuan/releases/latest' -UseBasicParsing
    $asset = $release.assets | Where-Object { $_.name -match '^yuan-[\d.]+-windows-x64\.zip$' } | Select-Object -First 1
    if (-not $asset) { throw "最新的发布 $($release.tag_name) 里没有 Windows 的包" }
    $file = Join-Path $tmp $asset.name
    $all = [math]::Round($asset.size / 1MB)
    Say "下载 $($asset.name)（$all MB）"
    # Invoke-WebRequest 画进度条会慢上十几倍，所以自己下、自己报。它和系统走同一个代理。
    $web = New-Object Net.WebClient
    $web.Headers.Add('User-Agent', 'yuan-install')
    $task = $web.DownloadFileTaskAsync($asset.browser_download_url, $file)
    while (-not $task.IsCompleted) {
      Start-Sleep -Milliseconds 500
      if (Test-Path -LiteralPath $file) { Write-Host -NoNewline "`r  $([math]::Round((Get-Item -LiteralPath $file).Length / 1MB)) / $all MB" }
    }
    Write-Host ''
    if ($task.IsFaulted) { throw $task.Exception.GetBaseException() }
    $hash = 'sha256:' + (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLower()
    if ($hash -ne $asset.digest) { throw "下载的包和发布页上的校验值对不上，没有装。`n  应该是 $($asset.digest)`n  实际是 $hash" }
    $file
  }

  function Get-Running { @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith("$app\", 'OrdinalIgnoreCase') }) }

  function Stop-Yuan {
    foreach ($core in Get-Running | Where-Object { $_.CommandLine -match 'yuan\.mjs"?\s.*\b(re)?start\b' }) {
      Say '停下正在跑的元'
      $where = if ($core.CommandLine -match '--data-dir (?:"([^"]+)"|(\S+))') { '--data-dir', "$($Matches[1])$($Matches[2])" } else { @() }
      & "$app\yuan.cmd" @where stop | Out-Host
    }
    for ($i = 0; $i -lt 20 -and (Get-Running); $i++) { Start-Sleep -Milliseconds 500 }
    $left = Get-Running
    if ($left) { throw "元还有程序没退：$(($left | ForEach-Object { "$($_.Name)（$($_.ProcessId)）" }) -join '、')。关掉它们再装一次" }
  }

  # Move-Item 整个目录改不了名时会一个个文件搬，搬到一半失败就两边各一半；这个要么成、要么一点没动。
  # 刚解开的文件杀毒软件会打开看一眼，所以等它几秒。
  function Move-Tree($from, $to) {
    for ($i = 0; ; $i++) {
      try { [IO.Directory]::Move($from, $to); return }
      catch { if ($i -ge 20) { throw "$from 里有文件正被别的程序开着，关掉它再来（$($_.Exception.GetBaseException().Message)）" }; Start-Sleep -Milliseconds 500 }
    }
  }
  function Remove-Tree($path) { if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force } }

  try {
    if ([Environment]::OSVersion.Version.Build -lt 17763) { throw '要 Windows 10 1809 或更新的系统' }
    $cpu = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    if ($cpu -ne 'AMD64') { throw "只有 x64 的包，这台电脑是 $cpu" }

    if (-not (Test-Git)) {
      $site = 'https://git-scm.com/download/win'
      if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { throw "元要用 Git for Windows 记东西、跑命令。先装好它再来：$site" }
      if ((Read-Host '元要用 Git for Windows 记东西、跑命令，这台电脑没有。用 winget 装上？(y/n)') -notmatch '^\s*[yY]') { throw "没有装 Git，元也就没装。自己装好它再来：$site" }
      winget install --exact --id Git.Git --source winget --scope user | Out-Host
      if (-not (Test-Git)) { throw "Git 没装上（winget 退出码 $LASTEXITCODE）。自己装好它再来：$site" }
    }

    New-Item -ItemType Directory -Force $tmp, $programs | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $inner = if ($PSScriptRoot) { Join-Path $PSScriptRoot 'yuan.zip' }
    if ($Zip -or -not $inner -or -not (Test-Path -LiteralPath $inner)) {
      $Zip = if ($Zip) { (Resolve-Path -LiteralPath $Zip).ProviderPath } else { Get-Latest }
      [IO.Compression.ZipFile]::ExtractToDirectory($Zip, "$tmp\box")
      $inner = "$tmp\box\yuan.zip"
    }

    # 先解好、试过，再停旧的：新包有问题时，正在用的那份一点没动。
    Say '解压（要一两分钟）'
    Remove-Tree $new
    # 系统带的 tar 比 .NET 解得快一倍多。它读不了系统代码页以外的路径，用户名可能就是，所以拷进去、在里面用相对路径解。
    New-Item -ItemType Directory $new | Out-Null
    Copy-Item -LiteralPath $inner "$new\yuan.zip"
    Push-Location -LiteralPath $new
    try { & "$env:SystemRoot\System32\tar.exe" -xf yuan.zip } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { throw "没解开（tar 退出码 $LASTEXITCODE），原因在上面" }
    Remove-Item -LiteralPath "$new\yuan.zip"
    & "$new\yuan.cmd" --help > $null
    if ($LASTEXITCODE -ne 0) { throw "新的这份跑不起来（退出码 $LASTEXITCODE），原因在上面" }

    Stop-Yuan
    Remove-Tree $old
    if (Test-Path -LiteralPath $app) { Move-Tree $app $old }
    try { Move-Tree $new $app }
    catch { if (Test-Path -LiteralPath $old) { Move-Tree $old $app }; throw }

    Say '放进开始菜单'
    $menu = [Environment]::GetFolderPath('Programs')
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut("$menu\Yuan.lnk")
    $link.TargetPath = "$env:SystemRoot\System32\conhost.exe"
    # 没有窗口的控制台，和开机自启一个办法。路径留给 cmd 展开：这个接口存不下系统代码页以外的字，用户名可能就是。
    $link.Arguments = '--headless cmd.exe /d /s /c ""%LOCALAPPDATA%\Programs\Yuan\yuan.cmd" open --app"'
    $link.IconLocation = '%LOCALAPPDATA%\Programs\Yuan\yuan.ico'
    $link.WorkingDirectory = '%USERPROFILE%'
    $link.Save()
    Move-Item -LiteralPath "$menu\Yuan.lnk" "$menu\元.lnk" -Force

    # 直接写注册表：SetEnvironmentVariable 会把里面的 %变量% 展开写死。
    $bin = "$app\bin"
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    $path = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
    if (($path -split ';') -notcontains $bin) {
      $kind = if ($path) { $key.GetValueKind('Path') } else { 'ExpandString' }
      $key.SetValue('Path', $(if ($path) { $path.TrimEnd(';') + ";$bin" } else { $bin }), $kind)
      [Environment]::SetEnvironmentVariable('YuanInstall', $null, 'User') # 只为告诉别的程序环境变量变了
    }
    if (($env:Path -split ';') -notcontains $bin) { $env:Path += ";$bin" }

    $version = (Get-Content -LiteralPath "$app\package.json" -Raw -Encoding UTF8 | ConvertFrom-Json).version
    $uninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Yuan'
    New-Item $uninstall -Force | Out-Null
    $size = [int]((Get-ChildItem -LiteralPath $app -Recurse -File | Measure-Object Length -Sum).Sum / 1KB)
    foreach ($item in @{
        DisplayName = '元'; DisplayVersion = $version; Publisher = 'YUAN'; DisplayIcon = "$app\yuan.ico"; InstallLocation = $app
        UninstallString = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$app\uninstall.ps1`" -Pause"
        EstimatedSize = $size; NoModify = 1; NoRepair = 1 }.GetEnumerator()) { Set-ItemProperty $uninstall $item.Key $item.Value }

    if (Test-Path -LiteralPath $old) { Say '清掉旧的那份'; Remove-Tree $old }
    Write-Host "元 $version 装好了。开始菜单里点「元」打开；新开的终端里可以用 yuan 命令。"
    if (-not $NoOpen) { Say '打开元'; Start-Process "$menu\元.lnk" }
  } catch {
    Write-Host "没装成：$($_.Exception.Message)" -ForegroundColor Red
    Write-Host "$($_.InvocationInfo.PositionMessage)" -ForegroundColor DarkGray
    if ($PSCommandPath) { exit 1 }
  } finally { Remove-Tree $tmp; Remove-Tree $new }
}
