<#
.SYNOPSIS
    MythOS Universal Bootstrap Installer for Windows (TSK-212 / SYS-REQ-095)
.DESCRIPTION
    One-line bootstrap script for installing MythOS on Windows 10/11.
    Downloads release artifacts, verifies SHA-256 integrity, configures PATH,
    and sets up Start Menu and Desktop shortcuts.
.PARAMETER Channel
    The release channel to download: 'release' (default), 'rc', or 'dev'.
.PARAMETER Version
    Specific SemVer version to install (e.g. '1.0.0'). Defaults to latest in channel.
.PARAMETER InstallDir
    Target directory for binaries. Defaults to $env:LOCALAPPDATA\Programs\mythos\bin.
.PARAMETER DryRun
    Simulate installation without making system modifications.
.EXAMPLE
    irm https://get.mythos.firmansyah.co/win | iex
.EXAMPLE
    & ([scriptblock]::Create((irm https://get.mythos.firmansyah.co/win))) -Channel rc -Version 1.2.0-rc.1
#>

[CmdletBinding()]
param (
    [ValidateSet('release', 'rc', 'dev')]
    [string]$Channel = $env:CHANNEL,

    [string]$Version = $env:VERSION,

    [ValidateSet('controller', 'logic-runtime', 'hmi-runtime', 'connector-modbus')]
    [string]$Profile = $(if ($env:MYTHOS_PROFILE) { $env:MYTHOS_PROFILE } else { 'controller' }),

    [string]$InstallDir = '',

    [switch]$DryRun,

    [switch]$NoShortcut,

    [switch]$Verbose
)

$ErrorActionPreference = 'Stop'

# Resolve default channel if empty
if (-not $Channel) {
    $Channel = 'release'
}

$RouterUrl = "https://get.mythos.firmansyah.co"
$CdnUrl    = "https://releases.mythos.firmansyah.co"

# Output helpers
function Write-ColorBanner {
    Write-Host @"
 __  __       _   _      ___  ____  
|  \/  |_   _| |_| |__  / _ \/ ___| 
| |\/| | | | | __| '_ \| | | \___ \ 
| |  | | |_| | |_| | | | |_| |___) |
|_|  |_|\__, |\__|_| |_|\___/|____/ 
        |___/                       
Next-Gen Linux-First Industrial SCADA & Soft-Logic Microkernel
==============================================================
"@ -ForegroundColor Cyan
}

function Log-Info([string]$msg) {
    Write-Host "[INFO] $msg" -ForegroundColor Cyan
}

function Log-Ok([string]$msg) {
    Write-Host "[OK] $msg" -ForegroundColor Green
}

function Log-Warn([string]$msg) {
    Write-Host "[WARN] $msg" -ForegroundColor Yellow
}

function Log-Err([string]$msg) {
    Write-Host "[ERROR] $msg" -ForegroundColor Red
}

Write-ColorBanner
Log-Info "Starting MythOS Windows Bootstrap Installer..."
Log-Info "Selected Channel: $Channel"
Log-Info "Product Profile: $Profile"
if ($Version) {
    Log-Info "Target Version: $Version"
} else {
    Log-Info "Target Version: latest ($Channel)"
}

# Architecture Detection
$arch = [System.Environment]::GetEnvironmentVariable("PROCESSOR_ARCHITECTURE")
$osArch = "x64"
if ($arch -eq "ARM64") {
    $osArch = "arm64"
} elseif ($arch -eq "AMD64") {
    $osArch = "x64"
} else {
    Log-Err "Unsupported Windows CPU Architecture: $arch. Only x64 and arm64 are supported."
    exit 1
}
Log-Ok "Detected Windows Architecture: $osArch"

# Destination Directory Setup
if (-not $InstallDir) {
    $BaseDir = Join-Path $env:LOCALAPPDATA "Programs\mythos"
    $BinDir  = Join-Path $BaseDir "bin"
    $DataDir = Join-Path $BaseDir "data"
} else {
    $BaseDir = $InstallDir
    $BinDir  = Join-Path $BaseDir "bin"
    $DataDir = Join-Path $BaseDir "data"
}

Log-Info "Installation Target: $BinDir"
Log-Info "Data Directory:      $DataDir"

$ProfileBinaries = switch ($Profile) {
    'controller' { @('mythos.exe', 'mythosctl.exe', 'mythos-server.exe', 'mythos-module-modbus.exe', 'mythos-module-hmi.exe', 'mythos-module-discovery.exe', 'mythos-module-runtime-vm.exe', 'mythos-module-logic.exe', 'mythos-module-data.exe'); break }
    'logic-runtime' { @('mythos.exe', 'mythosctl.exe', 'mythos-server.exe', 'mythos-module-runtime-vm.exe', 'mythos-module-logic.exe'); break }
    'hmi-runtime' { @('mythos.exe', 'mythosctl.exe', 'mythos-server.exe', 'mythos-module-hmi.exe', 'mythos-module-discovery.exe', 'mythos-module-data.exe'); break }
    'connector-modbus' { @('mythos-module-modbus.exe'); break }
    default { Log-Err "Unsupported product profile: $Profile"; exit 1 }
}
$ProfileHasService = $Profile -ne 'connector-modbus'

if ($DryRun) {
    Log-Info "=== DRY-RUN MODE ACTIVE ==="
    Log-Info "[DRY-RUN] Manifest URL: $CdnUrl/manifests/$Channel.json"
    $DryPackage = if ($Profile -eq 'controller') { "mythos-<version>-$($osArch).zip" } else { "mythos-$Profile-<version>-$($osArch).zip" }
    Log-Info "[DRY-RUN] Target product package: $DryPackage"
    Log-Info "[DRY-RUN] Would create directory: $BinDir"
    Log-Info "[DRY-RUN] Would create directory: $DataDir"
    Log-Info "[DRY-RUN] Would verify SHA-256 checksum with Get-FileHash"
    Log-Info "[DRY-RUN] Would append $BinDir to User PATH environment variable"
    if (-not $NoShortcut -and $ProfileHasService) {
        Log-Info "[DRY-RUN] Would create Start Menu shortcut in: $env:APPDATA\Microsoft\Windows\Start Menu\Programs"
        Log-Info "[DRY-RUN] Would create Desktop shortcut in: $env:USERPROFILE\Desktop"
    }
    Log-Ok "[DRY-RUN SUCCESS] All Windows installation parameters validated successfully."
    exit 0
}

# Ensure Directories Exist
if (-not (Test-Path $BinDir)) {
    New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
}
if (-not (Test-Path $DataDir)) {
    New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
}

$TempZip = Join-Path $env:TEMP "mythos-setup-$Channel.zip"
$ManifestUrl = "$CdnUrl/manifests/$Channel.json"
$TargetVersion = $Version

try {
    Log-Info "Querying remote release manifest from $ManifestUrl..."
    $Manifest = Invoke-RestMethod -Uri $ManifestUrl -TimeoutSec 10 -ErrorAction Stop
    if ($Manifest -and -not $TargetVersion) {
        $TargetVersion = $Manifest.version
    }
} catch {
    Log-Err "Could not reach the release manifest ($ManifestUrl). Installation stopped without a verified package."
    exit 1
}

if (-not $TargetVersion) {
    $TargetVersion = "0.1.0"
}
Log-Info "Installing MythOS v$TargetVersion ($Channel channel)..."

$PlatformTarget = if ($osArch -eq 'x64') { 'x86_64-pc-windows-msvc' } else { 'aarch64-pc-windows-msvc' }
$PackageName = if ($Profile -eq 'controller') { "mythos-$TargetVersion-$PlatformTarget.zip" } else { "mythos-$Profile-$TargetVersion-$PlatformTarget.zip" }
$PackageUrl = "$CdnUrl/channels/$Channel/$PackageName"
$Downloaded = $false

try {
    Log-Info "Downloading MythOS package from $PackageUrl..."
    Invoke-WebRequest -Uri $PackageUrl -OutFile $TempZip -TimeoutSec 30 -ErrorAction Stop
    $Downloaded = $true
} catch {
    Log-Err "Package not available at remote CDN ($PackageUrl). Installation stopped without creating a stub executable."
    exit 1
}

if ($Downloaded -and (Test-Path $TempZip)) {
    # SHA-256 Checksum Validation
    Log-Info "Calculating SHA-256 checksum..."
    $fileHash = (Get-FileHash -Path $TempZip -Algorithm SHA256).Hash.ToLower()
    Log-Ok "Calculated SHA-256: $fileHash"

    $ManifestPlatform = if ($Profile -eq 'controller') {
        $Manifest.platforms."$PlatformTarget"
    } elseif ($Manifest.profiles -and $Manifest.profiles."$Profile") {
        $Manifest.profiles."$Profile".platforms."$PlatformTarget"
    } else {
        $null
    }
    if (-not ($ManifestPlatform -and $ManifestPlatform.sha256)) {
        Log-Err "The release manifest does not provide a verifiable SHA-256 for $PlatformTarget."
        Remove-Item -Force $TempZip -ErrorAction SilentlyContinue
        exit 1
    }
    $expectedHash = $ManifestPlatform.sha256.ToLower()
    if ($fileHash -ne $expectedHash) {
        Log-Err "SHA-256 Checksum mismatch! Expected: $expectedHash, Actual: $fileHash"
        Remove-Item -Force $TempZip -ErrorAction SilentlyContinue
        exit 1
    }
    Log-Ok "SHA-256 checksum verified."

    # Extract Archive
    Log-Info "Extracting the verified release archive into $BaseDir..."
    Expand-Archive -Path $TempZip -DestinationPath $BaseDir -Force
    Remove-Item -Force $TempZip -ErrorAction SilentlyContinue
} else {
    Log-Err "The downloaded package was not found after download. Installation stopped."
    exit 1
}

$ProfileManifest = Join-Path $BaseDir 'profile.json'
if (-not (Test-Path $ProfileManifest -PathType Leaf)) {
    Log-Err "Downloaded package does not contain profile.json. Installation stopped."
    exit 1
}
try {
    $ProfileMetadata = Get-Content -Raw -Path $ProfileManifest | ConvertFrom-Json
    if ($ProfileMetadata.profile -ne $Profile) {
        Log-Err "Downloaded package profile '$($ProfileMetadata.profile)' does not match requested profile '$Profile'. Installation stopped."
        exit 1
    }
} catch {
    Log-Err "Downloaded profile.json is invalid. Installation stopped."
    exit 1
}
foreach ($binary in $ProfileBinaries) {
    $path = Join-Path $BinDir $binary
    if (-not (Test-Path $path -PathType Leaf)) {
        Log-Err "Downloaded package '$Profile' does not contain bin/$binary. Installation stopped."
        exit 1
    }
}

# Update User PATH
$CurrentPath = [System.Environment]::GetEnvironmentVariable("Path", [System.EnvironmentVariableTarget]::User)
if ($CurrentPath -notlike "*$BinDir*") {
    Log-Info "Adding $BinDir to User PATH environment variable..."
    $NewPath = "$CurrentPath;$BinDir"
    [System.Environment]::SetEnvironmentVariable("Path", $NewPath, [System.EnvironmentVariableTarget]::User)
    $env:Path = "$env:Path;$BinDir"
    Log-Ok "User PATH updated successfully."
} else {
    Log-Info "Path $BinDir already present in User PATH."
}

# Save state
$CurrentState = @{
    channel      = $Channel
    version      = $TargetVersion
    platform     = "windows-$osArch"
    installed_at = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    data_dir     = $DataDir
    profile      = $Profile
} | ConvertTo-Json

Set-Content -Path (Join-Path $BaseDir "current.json") -Value $CurrentState -Encoding UTF8

# Register Shortcuts (Start Menu & Desktop)
if (-not $NoShortcut -and $ProfileHasService) {
    Log-Info "Creating application shortcuts..."
    $WshShell = New-Object -ComObject WScript.Shell

    # Start Menu Shortcut
    $StartMenuDir = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
    $StartMenuShortcut = Join-Path $StartMenuDir "MythOS Industrial SCADA.lnk"
    $Shortcut = $WshShell.CreateShortcut($StartMenuShortcut)
    
    $ServerExe = Join-Path $BinDir "mythos-server.exe"
    $Shortcut.TargetPath = $ServerExe
    $Shortcut.Description = "MythOS Next-Generation Industrial SCADA & Engineering Studio"
    $Shortcut.WorkingDirectory = $BaseDir
    $Shortcut.Save()
    Log-Ok "Registered Start Menu shortcut at $StartMenuShortcut"

    # Desktop Shortcut
    $DesktopDir = [System.Environment]::GetFolderPath([System.Environment+SpecialFolder]::Desktop)
    if ($DesktopDir -and (Test-Path $DesktopDir)) {
        $DesktopShortcut = Join-Path $DesktopDir "MythOS Industrial SCADA.lnk"
        $DShortcut = $WshShell.CreateShortcut($DesktopShortcut)
        $DShortcut.TargetPath = $ServerExe
        $DShortcut.Description = "MythOS Next-Generation Industrial SCADA & Engineering Studio"
        $DShortcut.WorkingDirectory = $BaseDir
        $DShortcut.Save()
        Log-Ok "Registered Desktop shortcut at $DesktopShortcut"
    }
}

Write-Host @"

================================================================
  MythOS Windows Installation Complete!
================================================================
  Channel:      $Channel
  Version:      $TargetVersion
  Profile:      $Profile
  Binary Dir:   $BinDir
  Data Dir:     $DataDir
"@ -ForegroundColor Green
if ($ProfileHasService) {
    Write-Host "To launch the selected runtime: run 'mythos-server' in PowerShell or use the Start Menu shortcut."
}
