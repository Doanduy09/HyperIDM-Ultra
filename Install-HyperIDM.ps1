# [VERIFIED-GOLDEN: part5-windows-installer | 2026-12-04 | DO NOT MODIFY UNLESS TARGETED]
param(
    [switch]$ForceCompile
)

$ErrorActionPreference = 'Stop'

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "   ⚡ DUYTAI 64-BIT — UNIVERSAL WINDOWS INSTALLER" -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan

$sourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$installDir = Join-Path $env:LOCALAPPDATA "Programs\Duytai"
$binDir = Join-Path $installDir "bin"
$publicDir = Join-Path $installDir "public"
$extDir = Join-Path $installDir "extension"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

Write-Host "[1/6] Creating installation directory: $installDir" -ForegroundColor Yellow
New-Item -Path $installDir -ItemType Directory -Force | Out-Null
New-Item -Path $binDir -ItemType Directory -Force | Out-Null
New-Item -Path $publicDir -ItemType Directory -Force | Out-Null
New-Item -Path $extDir -ItemType Directory -Force | Out-Null

# Ensure Node.js is available on target Windows PC
if (-not (Get-Command node -ErrorAction SilentlyContinue) -and -not (Test-Path "C:\Program Files\nodejs\node.exe")) {
    Write-Host "[*] Installing Node.js 64-bit runtime via WinGet..." -ForegroundColor Yellow
    try {
        & winget install OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements --silent
    } catch {
        Write-Warning "WinGet Node.js install skipped/failed: $($_.Exception.Message)"
    }
}

# Gracefully shut down existing daemon & desktop process before overwriting binaries
try {
    $tokenPath = Join-Path $env:LOCALAPPDATA "Duytai\auth.token"
    if (Test-Path $tokenPath) {
        $tok = (Get-Content -Path $tokenPath -Raw -ErrorAction SilentlyContinue).Trim()
        if ($tok) {
            Invoke-RestMethod -Uri "http://127.0.0.1:17890/api/shutdown" -Method Post -Headers @{ "X-Duytai-Token" = $tok } -Body "{}" -ContentType "application/json" -TimeoutSec 2 -ErrorAction SilentlyContinue | Out-Null
            Start-Sleep -Milliseconds 300
        }
    }
} catch {}
Stop-Process -Name "Duytai", "HyperIDM", "duytai-turbo" -Force -ErrorAction SilentlyContinue
try {
    $normInstEsc = [Regex]::Escape($installDir.TrimEnd('\'))
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and ($_.CommandLine -match $normInstEsc) } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
} catch {}
Start-Sleep -Milliseconds 300

Write-Host "[2/6] Copying Duytai 64-bit engine, Native Host & Browser Extension..." -ForegroundColor Yellow
if ($sourceDir.TrimEnd('\') -ne $installDir.TrimEnd('\')) {
    foreach ($f in @("package.json", "engine.js", "server.js", "idm-features.js", "download-policies.js", "verified-repair.js", "hash-worker.js", "clipboard-batch.js", "cli.js", "duytai-native-host.js", "HyperIDM.cs", "app.manifest", "Install-HyperIDM.ps1")) {
        if (Test-Path "$sourceDir\$f") {
            Copy-Item -Path "$sourceDir\$f" -Destination "$installDir\$f" -Force
        }
    }
    if (Test-Path "$sourceDir\assets\*") {
        New-Item -Path "$installDir\assets" -ItemType Directory -Force | Out-Null
        Copy-Item -Path "$sourceDir\assets\*" -Destination "$installDir\assets" -Recurse -Force
    }
    if (Test-Path "$sourceDir\public\*") {
        Copy-Item -Path "$sourceDir\public\*" -Destination $publicDir -Recurse -Force
    }
    if (Test-Path "$sourceDir\extension\*") {
        Copy-Item -Path "$sourceDir\extension\*" -Destination $extDir -Recurse -Force
    }
}

# Register Native Messaging Host for ALL major browsers (Chrome, Edge, CocCoc, Brave, Firefox)
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$nodeExe = if ($nodeCmd) { $nodeCmd.Source } else { $null }
if (-not $nodeExe -and (Test-Path "C:\Program Files\nodejs\node.exe")) { $nodeExe = "C:\Program Files\nodejs\node.exe" }
if (-not $nodeExe) { $nodeExe = "node.exe" }

$nativeCmdPath = Join-Path $installDir "duytai-native-host.cmd"
[System.IO.File]::WriteAllText($nativeCmdPath, "@echo off`r`nchcp 65001 > nul`r`n`"$nodeExe`" `"%~dp0duytai-native-host.js`" %*`r`n", $utf8NoBom)

$chromeNmJson = @{
    name = "com.duytai.idm"
    description = "Duytai 64-Bit Browser Native Messaging Host"
    path = $nativeCmdPath
    type = "stdio"
    allowed_origins = @(
        "chrome-extension://knpgakkbngbpcijjehpjflnflccdlaon/"
    )
} | ConvertTo-Json -Depth 3
$nmJsonPath = Join-Path $installDir "com.duytai.idm.json"
[System.IO.File]::WriteAllText($nmJsonPath, $chromeNmJson, $utf8NoBom)

$ffNmJson = @{
    name = "com.duytai.idm"
    description = "Duytai 64-Bit Firefox Native Messaging Host"
    path = $nativeCmdPath
    type = "stdio"
    allowed_extensions = @("duytai-idm@doanduy.dev")
} | ConvertTo-Json -Depth 3
$ffNmJsonPath = Join-Path $installDir "com.duytai.idm.firefox.json"
[System.IO.File]::WriteAllText($ffNmJsonPath, $ffNmJson, $utf8NoBom)

foreach ($regRoot in @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.duytai.idm",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.duytai.idm",
    "HKCU:\Software\CocCoc\Browser\NativeMessagingHosts\com.duytai.idm",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.duytai.idm"
)) {
    New-Item -Path $regRoot -Force | Out-Null
    Set-ItemProperty -Path $regRoot -Name "(Default)" -Value $nmJsonPath -Force
}
New-Item -Path "HKCU:\Software\Mozilla\NativeMessagingHosts\com.duytai.idm" -Force | Out-Null
Set-ItemProperty -Path "HKCU:\Software\Mozilla\NativeMessagingHosts\com.duytai.idm" -Name "(Default)" -Value $ffNmJsonPath -Force

# Bundle or download yt-dlp.exe atomically for YouTube/Streaming Engine
if (($sourceDir.TrimEnd('\') -ne $installDir.TrimEnd('\')) -and (Test-Path "$sourceDir\bin\yt-dlp.exe")) {
    Copy-Item -Path "$sourceDir\bin\yt-dlp.exe" -Destination "$binDir\yt-dlp.exe" -Force
} elseif (-not (Test-Path "$binDir\yt-dlp.exe")) {
    Write-Host "[*] Downloading standalone 64-bit yt-dlp.exe..." -ForegroundColor Yellow
    $ytTmp = "$binDir\yt-dlp.exe.tmp"
    try {
        & "$env:SystemRoot\System32\curl.exe" -f -L -s -o $ytTmp "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"
        if ($LASTEXITCODE -eq 0 -and (Test-Path $ytTmp) -and (Get-Item $ytTmp).Length -gt 1048576) {
            Move-Item -Path $ytTmp -Destination "$binDir\yt-dlp.exe" -Force
        } else {
            Remove-Item -Path $ytTmp -Force -ErrorAction SilentlyContinue
            Write-Warning "yt-dlp.exe download failed or incomplete (HTTP error). YouTube fallback will use system yt-dlp if available."
        }
    } catch {
        Remove-Item -Path $ytTmp -Force -ErrorAction SilentlyContinue
    }
}

if (($sourceDir.TrimEnd('\') -ne $installDir.TrimEnd('\')) -and (Test-Path "$sourceDir\bin\ffmpeg.exe")) {
    Copy-Item -Path "$sourceDir\bin\ffmpeg.exe" -Destination "$binDir\ffmpeg.exe" -Force
}
$ffmpegLocal = $null
if (Test-Path "$env:LOCALAPPDATA\hermes\tools") {
    $ffmpegLocal = Get-ChildItem "$env:LOCALAPPDATA\hermes\tools" -Recurse -Filter "ffmpeg.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
}
if (-not $ffmpegLocal) {
    $ffmpegCmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
    if ($ffmpegCmd -and (Test-Path $ffmpegCmd.Source)) { $ffmpegLocal = Get-Item $ffmpegCmd.Source }
}
if ($ffmpegLocal -and -not (Test-Path "$binDir\ffmpeg.exe")) {
    Copy-Item -Path $ffmpegLocal.FullName -Destination "$binDir\ffmpeg.exe" -Force
}

if (($sourceDir.TrimEnd('\') -ne $installDir.TrimEnd('\')) -and (Test-Path "$sourceDir\bin\duytai-turbo.exe")) {
    Copy-Item -Path "$sourceDir\bin\duytai-turbo.exe" -Destination "$binDir\duytai-turbo.exe" -Force
}

Write-Host "[3/6] Preparing Native 64-Bit Windows Executable (Duytai.exe)..." -ForegroundColor Yellow
$csc = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$icoFlag = if (Test-Path "$installDir\assets\Duytai.ico") { "/win32icon:$installDir\assets\Duytai.ico" } elseif (Test-Path "$sourceDir\assets\Duytai.ico") { "/win32icon:$sourceDir\assets\Duytai.ico" } else { $null }
$manifestFlag = if (Test-Path "$installDir\app.manifest") { "/win32manifest:$installDir\app.manifest" } elseif (Test-Path "$sourceDir\app.manifest") { "/win32manifest:$sourceDir\app.manifest" } else { $null }

$prebuiltOk = $false
if (-not $ForceCompile -and (Test-Path "$installDir\Duytai.exe") -and (Test-Path "$installDir\HyperIDM.cs")) {
    if ((Get-Item "$installDir\Duytai.exe").LastWriteTimeUtc -ge (Get-Item "$installDir\HyperIDM.cs").LastWriteTimeUtc) {
        $prebuiltOk = $true
    }
}

if (-not $prebuiltOk -and (Test-Path $csc) -and (Test-Path "$installDir\HyperIDM.cs")) {
    $cscArgs = @("/nologo", "/target:winexe", "/platform:x64", "/optimize+", "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", "/r:System.Core.dll", "/r:System.Web.Extensions.dll")
    if ($icoFlag) { $cscArgs += $icoFlag }
    if ($manifestFlag) { $cscArgs += $manifestFlag }
    $cscArgs += @("/out:$installDir\Duytai.exe", "$installDir\HyperIDM.cs")
    & $csc @cscArgs
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to compile Duytai.exe via csc.exe (exit code $LASTEXITCODE)"
    }
} elseif (-not $prebuiltOk -and (Test-Path "$sourceDir\Duytai.exe") -and ($sourceDir.TrimEnd('\') -ne $installDir.TrimEnd('\'))) {
    Copy-Item -Path "$sourceDir\Duytai.exe" -Destination "$installDir\Duytai.exe" -Force
}

if (Test-Path "$installDir\Duytai.exe") {
    Copy-Item -Path "$installDir\Duytai.exe" -Destination "$installDir\HyperIDM.exe" -Force
}

$cmdContent = "@echo off`r`nchcp 65001 > nul`r`n`"$nodeExe`" `"%~dp0cli.js`" %*`r`n"
[System.IO.File]::WriteAllText((Join-Path $installDir "duytai-cli.cmd"), $cmdContent, $utf8NoBom)
[System.IO.File]::WriteAllText((Join-Path $installDir "duytai.cmd"), $cmdContent, $utf8NoBom)

Write-Host "[4/6] Creating Desktop & Start Menu Shortcuts (Duytai)..." -ForegroundColor Yellow
$wsh = New-Object -ComObject WScript.Shell
$desktopPath = [Environment]::GetFolderPath("Desktop")
$startMenuPath = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"

foreach ($folder in @($desktopPath, $startMenuPath)) {
    $oldLnk = Join-Path $folder "HyperIDM Ultra.lnk"
    if (Test-Path $oldLnk) { Remove-Item $oldLnk -Force -ErrorAction SilentlyContinue }
    $lnk = $wsh.CreateShortcut((Join-Path $folder "Duytai.lnk"))
    $lnk.TargetPath = "$installDir\Duytai.exe"
    $lnk.WorkingDirectory = $installDir
    $lnk.Description = "Duytai 64-Bit Download Accelerator"
    $lnk.Save()
}

Write-Host "[5/6] Registering duytai:// URL Protocol & User PATH..." -ForegroundColor Yellow
foreach ($proto in @("duytai", "hyperidm")) {
    New-Item -Path "HKCU:\Software\Classes\$proto" -Force | Out-Null
    Set-ItemProperty -Path "HKCU:\Software\Classes\$proto" -Name "(Default)" -Value "URL:Duytai Protocol" -Force
    Set-ItemProperty -Path "HKCU:\Software\Classes\$proto" -Name "URL Protocol" -Value "" -Force
    New-Item -Path "HKCU:\Software\Classes\$proto\shell\open\command" -Force | Out-Null
    Set-ItemProperty -Path "HKCU:\Software\Classes\$proto\shell\open\command" -Name "(Default)" -Value "`"$installDir\Duytai.exe`" `"%1`"" -Force
}

# Preserve REG_EXPAND_SZ when updating HKCU\Environment\Path
$envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
try {
    $rawUserPath = $envKey.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $valKind = if ($rawUserPath) { $envKey.GetValueKind("Path") } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
    $pathEntries = @()
    if ($rawUserPath) {
        $pathEntries = $rawUserPath -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' }
    }
    $normInstall = $installDir.TrimEnd('\')
    $alreadyInPath = $false
    foreach ($entry in $pathEntries) {
        $expandedEntry = [Environment]::ExpandEnvironmentVariables($entry).TrimEnd('\')
        if ($expandedEntry.Equals($normInstall, [System.StringComparison]::OrdinalIgnoreCase)) {
            $alreadyInPath = $true
            break
        }
    }
    if (-not $alreadyInPath) {
        $pathEntries += $installDir
        $envKey.SetValue("Path", ($pathEntries -join ';'), $valKind)
    }
} finally {
    if ($envKey) { $envKey.Close() }
}
if (($env:Path -split ';' | ForEach-Object { $_.Trim().TrimEnd('\') }) -notcontains $installDir.TrimEnd('\')) {
    $env:Path = "$env:Path;$installDir"
}

New-Item -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Force | Out-Null
Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "HyperIDMUltra" -ErrorAction SilentlyContinue
Set-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "Duytai" -Value "`"$installDir\Duytai.exe`" --tray" -Force

$uninstScriptPath = Join-Path $installDir "Uninstall-Duytai.ps1"
$uninstScript = @'
$ErrorActionPreference = 'SilentlyContinue'
$installDir = Join-Path $env:LOCALAPPDATA "Programs\Duytai"
try {
    $tokenPath = Join-Path $env:LOCALAPPDATA "Duytai\auth.token"
    if (Test-Path $tokenPath) {
        $tok = (Get-Content -Path $tokenPath -Raw).Trim()
        if ($tok) {
            Invoke-RestMethod -Uri "http://127.0.0.1:17890/api/shutdown" -Method Post -Headers @{ "X-Duytai-Token" = $tok } -Body "{}" -ContentType "application/json" -TimeoutSec 2 | Out-Null
        }
    }
} catch {}
Stop-Process -Name "Duytai", "HyperIDM", "duytai-turbo" -Force
$normInstEsc = [Regex]::Escape($installDir.TrimEnd('\'))
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -and ($_.CommandLine -match $normInstEsc) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "Duytai"
foreach ($proto in @("duytai", "hyperidm")) {
    Remove-Item -Path "HKCU:\Software\Classes\$proto" -Recurse -Force
}
foreach ($regRoot in @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.duytai.idm",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.duytai.idm",
    "HKCU:\Software\CocCoc\Browser\NativeMessagingHosts\com.duytai.idm",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.duytai.idm",
    "HKCU:\Software\Mozilla\NativeMessagingHosts\com.duytai.idm"
)) {
    Remove-Item -Path $regRoot -Recurse -Force
}
$envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
if ($envKey) {
    try {
        $rawPath = $envKey.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        $valKind = $envKey.GetValueKind("Path")
        if ($rawPath) {
            $normInstall = $installDir.TrimEnd('\')
            $kept = @($rawPath -split ';' | Where-Object {
                $_.Trim() -ne '' -and (-not [Environment]::ExpandEnvironmentVariables($_.Trim()).TrimEnd('\').Equals($normInstall, [System.StringComparison]::OrdinalIgnoreCase))
            })
            $envKey.SetValue("Path", ($kept -join ';'), $valKind)
        }
    } finally { $envKey.Close() }
}
$desktopLnk = Join-Path ([Environment]::GetFolderPath("Desktop")) "Duytai.lnk"
$startLnk = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Duytai.lnk"
Remove-Item -Path $desktopLnk, $startLnk -Force
Remove-Item -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Duytai" -Recurse -Force
Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" -ArgumentList "/c ping 127.0.0.1 -n 2 > nul & rd /s /q `"$installDir`"" -WindowStyle Hidden
'@
[System.IO.File]::WriteAllText($uninstScriptPath, $uninstScript, $utf8NoBom)

$psFullExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$uninstKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Duytai"
New-Item -Path $uninstKey -Force | Out-Null
Set-ItemProperty -Path $uninstKey -Name "DisplayName" -Value "Duytai 64-Bit — Trình Tăng Tốc Tải Xuống" -Force
Set-ItemProperty -Path $uninstKey -Name "DisplayVersion" -Value "7.9.5" -Force
Set-ItemProperty -Path $uninstKey -Name "Publisher" -Value "DOANDUY Software" -Force
Set-ItemProperty -Path $uninstKey -Name "InstallLocation" -Value $installDir -Force
Set-ItemProperty -Path $uninstKey -Name "DisplayIcon" -Value "$installDir\Duytai.exe" -Force
Set-ItemProperty -Path $uninstKey -Name "UninstallString" -Value "`"$psFullExe`" -NoProfile -ExecutionPolicy Bypass -File `"$uninstScriptPath`"" -Force

Write-Host "[6/6] Installation Complete! Installed at: $installDir\Duytai.exe (CLI: duytai-cli)" -ForegroundColor Green
# [/VERIFIED-GOLDEN]

# Extension first-run helper (Load unpacked) — Chrome locks Secure Preferences so Setup cannot silent-inject MV3.
$extGuide = @"
Duytai Browser Extension — cai 1 lan (Chrome / Edge / Coc Coc / Brave)
======================================================================
1) Mo chrome://extensions  (hoac edge://extensions)
2) Bat "Developer mode" (goc tren ben phai)
3) Bam "Load unpacked" / "Tai tiện ích đã giải nén"
4) Chon thu muc sau (da copy san vao Clipboard):
   $extDir

Native Messaging host da dang ky boi Setup — khong can sua tay.
Firefox: about:debugging#/runtime/this-firefox → Load Temporary Add-on → chon manifest.json trong thu muc tren.
"@
[System.IO.File]::WriteAllText((Join-Path $installDir "CAI-EXTENSION.txt"), $extGuide, $utf8NoBom)
try { Set-Clipboard -Value $extDir } catch {}
Write-Host ""
Write-Host ">>> Tien ich trinh duyet: bat Developer mode → Load unpacked → dan path (da copy Clipboard):" -ForegroundColor Yellow
Write-Host "    $extDir" -ForegroundColor Cyan
Write-Host "    Huong dan: $installDir\CAI-EXTENSION.txt" -ForegroundColor DarkGray
try { Start-Process "chrome://extensions" -ErrorAction SilentlyContinue } catch {}
try { explorer.exe $extDir } catch {}
