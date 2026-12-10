<#
.SYNOPSIS
Installs (or updates) Grafana with the CANsub data source on Windows.

.DESCRIPTION
Downloads the latest Grafana release from grafana.com and the latest CANsub data source
release from GitHub, and sets them up in one folder (default: %USERPROFILE%\grafana-cansub):

  grafana-<version>\  Grafana itself (replaced on updates)
  data\               dashboards, data sources and users (grafana.db), logs and plugins
  grafana.ini         settings: port, data folder, permission to load the unsigned plugin
  start-grafana.cmd   starts Grafana

Run it again to update Grafana and the plugin: data and settings are kept.
No administrator rights are needed. Grafana runs while start-grafana.cmd's window is open.

.PARAMETER InstallDir
Folder to install to. Default: %USERPROFILE%\grafana-cansub

.PARAMETER Port
Port of Grafana's web page (http://localhost:<Port>). Default: 3000. Only used when grafana.ini is created.

.PARAMETER PluginZip
Path to a plugin ZIP to install instead of the latest GitHub release.

.PARAMETER Autostart
Also start Grafana when you log in to Windows.

.PARAMETER NoStart
Do not start Grafana after installing.

.EXAMPLE
powershell -ExecutionPolicy Bypass -File install-grafana.ps1

.EXAMPLE
powershell -ExecutionPolicy Bypass -File install-grafana.ps1 -Port 3001 -Autostart
#>
[CmdletBinding()]
param(
    [string]$InstallDir = (Join-Path $HOME 'grafana-cansub'),
    [int]$Port = 3000,
    [string]$PluginZip,
    [switch]$Autostart,
    [switch]$NoStart
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'  # Invoke-WebRequest is much faster without the progress bar
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$PluginId = 'csselectronics-cansub-datasource'
$PluginRepo = 'CSS-Electronics/grafana-cansub'

function Write-Step([string]$Text) { Write-Host "==> $Text" -ForegroundColor Cyan }

# grafana.com rate-limits its API: retry with a pause.
function Invoke-Api([string]$Uri) {
    for ($attempt = 1; ; $attempt++) {
        try { return Invoke-RestMethod $Uri -Headers @{ 'User-Agent' = 'install-grafana.ps1' } }
        catch {
            $status = $_.Exception.Response.StatusCode.value__
            if ($attempt -ge 5 -or ($status -and $status -ne 429 -and $status -lt 500)) { throw }
            Write-Host "    $Uri is busy, retrying in $(15 * $attempt) s"
            Start-Sleep -Seconds (15 * $attempt)
        }
    }
}

function Get-LatestGrafana {
    $versions = (Invoke-Api 'https://grafana.com/api/grafana/versions').items |
        Where-Object { $_.version -match '^\d+\.\d+\.\d+$' } |
        Sort-Object { [version]$_.version } -Descending |
        Select-Object -First 3
    foreach ($v in $versions) {
        $package = (Invoke-Api "https://grafana.com/api/grafana/versions/$($v.version)/packages").items |
            Where-Object { $_.os -eq 'win' -and $_.arch -eq 'amd64' -and $_.url -match '\.(tar\.gz|zip)$' } |
            Select-Object -First 1
        if ($package) { return @{ Version = $v.version; Url = $package.url; Sha256 = $package.sha256 } }
    }
    throw 'No Grafana release for Windows found on grafana.com.'
}

function Get-PluginZip([string]$Folder) {
    if ($PluginZip) { return (Resolve-Path $PluginZip).Path }
    $release = Invoke-Api "https://api.github.com/repos/$PluginRepo/releases/latest"
    $asset = $release.assets | Where-Object { $_.name -match "^$PluginId-.*\.zip$" } | Select-Object -First 1
    if (-not $asset) { throw "Release $($release.tag_name) has no plugin ZIP." }
    $path = Join-Path $Folder $asset.name
    Write-Step "Downloading the CANsub data source $($release.tag_name)"
    Invoke-WebRequest $asset.browser_download_url -OutFile $path -UseBasicParsing
    return $path
}

function Stop-InstalledGrafana {
    $running = Get-Process grafana, grafana-server -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -and $_.Path.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase) }
    if ($running) {
        Write-Step 'Stopping the running Grafana'
        $running | Stop-Process -Force
        Start-Sleep -Seconds 2
    }
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$InstallDir = (Resolve-Path $InstallDir).Path
$dataDir = Join-Path $InstallDir 'data'
$pluginsDir = Join-Path $dataDir 'plugins'
$download = Join-Path $InstallDir 'download'
New-Item -ItemType Directory -Force -Path $pluginsDir, $download | Out-Null

# Grafana
$grafana = Get-LatestGrafana
$homeDir = Join-Path $InstallDir "grafana-$($grafana.Version)"
if (Test-Path (Join-Path $homeDir 'bin\grafana.exe')) {
    Write-Step "Grafana $($grafana.Version) is installed already"
} else {
    Write-Step "Downloading Grafana $($grafana.Version) (about 500 MB)"
    $archive = Join-Path $download ([IO.Path]::GetFileName($grafana.Url))
    Invoke-WebRequest $grafana.Url -OutFile $archive -UseBasicParsing
    if ($grafana.Sha256 -and (Get-FileHash $archive -Algorithm SHA256).Hash -ne $grafana.Sha256) {
        Remove-Item $archive -Force
        throw 'The Grafana download is damaged (checksum mismatch). Run the script again.'
    }
    Write-Step 'Unpacking Grafana'
    $unpack = Join-Path $download 'unpack'
    Remove-Item $unpack -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Path $unpack | Out-Null
    $global:LASTEXITCODE = 0
    if ($archive -like '*.zip') { Expand-Archive $archive -DestinationPath $unpack } else { tar -xzf $archive -C $unpack }
    if ($LASTEXITCODE) { throw 'Unpacking Grafana failed.' }
    $unpacked = Get-ChildItem $unpack -Directory | Select-Object -First 1
    Stop-InstalledGrafana
    Move-Item $unpacked.FullName $homeDir
    Remove-Item $archive, $unpack -Recurse -Force
}

# Plugin
$zip = Get-PluginZip $download
Stop-InstalledGrafana
Write-Step 'Installing the CANsub data source'
Remove-Item (Join-Path $pluginsDir $PluginId) -Recurse -Force -ErrorAction SilentlyContinue
Expand-Archive $zip -DestinationPath $pluginsDir -Force
if (-not $PluginZip) { Remove-Item $zip -Force }
if (-not (Test-Path (Join-Path $pluginsDir "$PluginId\plugin.json"))) { throw "$zip does not contain the $PluginId folder." }

# Settings: created once, so changes made later are kept. Unsigned plugins must be allowed by ID.
$ini = Join-Path $InstallDir 'grafana.ini'
if (-not (Test-Path $ini)) {
    Write-Step "Writing $ini"
    $slash = { param($p) $p -replace '\\', '/' }
    @"
; Grafana settings for this installation. Grafana's defaults: grafana-<version>\conf\defaults.ini
[server]
http_port = $Port

[paths]
data = $(& $slash $dataDir)
logs = $(& $slash (Join-Path $dataDir 'log'))
plugins = $(& $slash $pluginsDir)

[plugins]
; The CANsub data source is not signed by Grafana, so it must be allowed by ID.
allow_loading_unsigned_plugins = $PluginId
"@ | Set-Content -Path $ini -Encoding ASCII
} elseif (-not (Select-String -Path $ini -Pattern $PluginId -Quiet)) {
    Write-Warning "$ini does not allow $PluginId. Add it to allow_loading_unsigned_plugins in [plugins]."
}

# Start script, always pointing at the installed Grafana version
$start = Join-Path $InstallDir 'start-grafana.cmd'
@"
@echo off
title Grafana (close this window to stop it)
cd /d "%~dp0grafana-$($grafana.Version)"
bin\grafana.exe server --homepath "%~dp0grafana-$($grafana.Version)" --config "%~dp0grafana.ini"
"@ | Set-Content -Path $start -Encoding ASCII

# Older Grafana versions are no longer used: data and settings live outside them
Get-ChildItem $InstallDir -Directory -Filter 'grafana-*' | Where-Object { $_.FullName -ne $homeDir } |
    ForEach-Object { Write-Step "Removing $($_.Name)"; Remove-Item $_.FullName -Recurse -Force }
Remove-Item $download -Recurse -Force -ErrorAction SilentlyContinue

if ($Autostart) {
    $shortcut = Join-Path ([Environment]::GetFolderPath('Startup')) 'Grafana (CANsub).lnk'
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
    $link.TargetPath = $start
    $link.WorkingDirectory = $InstallDir
    $link.WindowStyle = 7  # minimized
    $link.Save()
    Write-Step "Grafana starts when you log in ($shortcut)"
}

$port = (Select-String -Path $ini -Pattern '^\s*http_port\s*=\s*(\d+)' | Select-Object -First 1).Matches.Groups[1].Value
if (-not $port) { $port = 3000 }
$url = "http://localhost:$port"
if (-not $NoStart) {
    Write-Step 'Starting Grafana'
    Start-Process -FilePath $start -WorkingDirectory $InstallDir -WindowStyle Minimized
    $deadline = (Get-Date).AddMinutes(3)
    do {
        Start-Sleep -Seconds 2
        try { Invoke-WebRequest "$url/api/health" -UseBasicParsing -TimeoutSec 2 | Out-Null; $up = $true } catch { $up = $false }
    } until ($up -or (Get-Date) -gt $deadline)
    if ($up) { Start-Process $url } else { Write-Warning "Grafana did not answer at $url yet. Check the Grafana window." }
}

Write-Host ''
Write-Host "Grafana $($grafana.Version) with the CANsub data source is installed in $InstallDir." -ForegroundColor Green
Write-Host "Open $url and log in with admin / admin (first start), then add the CANsub data source."
Write-Host "Start Grafana later with $start. Run this script again to update."
