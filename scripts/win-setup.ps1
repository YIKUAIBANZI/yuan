# Lets the Mac running Yuan sign in to this PC over SSH. Run once in an elevated PowerShell.
# Keep this file ASCII: PowerShell 5.1 reads a file without a BOM in the system code page.
param(
  [Parameter(Mandatory)][string]$Mac,
  [string]$Key = "$HOME\Downloads\yuan_win.pub"
)
$ErrorActionPreference = 'Stop'
$pub = (Get-Content $Key -Raw).Trim()

$cap = 'OpenSSH.Server~~~~0.0.1.0'
if ((Get-WindowsCapability -Online -Name $cap).State -ne 'Installed') { Add-WindowsCapability -Online -Name $cap | Out-Null }

# Narrow the firewall rule before the service starts: the one Windows creates lets anyone reach port 22.
$rule = 'OpenSSH-Server-In-TCP'
if (-not (Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -Name $rule -DisplayName 'OpenSSH Server (sshd)' -Direction Inbound -Protocol TCP -LocalPort 22 -Action Allow | Out-Null
}
Set-NetFirewallRule -Name $rule -Enabled True -Profile Any -RemoteAddress $Mac

Set-Service sshd -StartupType Automatic
Start-Service sshd

# Administrators sign in with this file, not the one in their profile. SIDs: Administrators, SYSTEM.
$file = "$env:ProgramData\ssh\administrators_authorized_keys"
if (-not (Test-Path $file) -or -not (Select-String -Path $file -SimpleMatch $pub -Quiet)) { Add-Content -Path $file -Value "`r`n$pub" -Encoding ascii }
icacls.exe $file /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F' | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls failed on $file" }

Write-Host "Done. Account: $(whoami)"
