# [VERIFIED-GOLDEN: part5-windows-authenticode-signer | 2026-12-04 | DO NOT MODIFY UNLESS TARGETED]
param(
    [Alias("TargetFiles")]
    [string[]]$TargetPaths = @(),
    [string]$TimestampServer = "",
    [switch]$AllowSelfSignedDev
)

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $TargetPaths -or $TargetPaths.Count -eq 0) {
    $TargetPaths = @(
        (Join-Path $scriptDir "Duytai.exe"),
        (Join-Path $scriptDir "HyperIDM.exe"),
        (Join-Path $scriptDir "Duytai-Setup.exe"),
        (Join-Path $scriptDir "HyperIDM-Setup.exe")
    )
}

$tsUrl = if ($TimestampServer) { $TimestampServer } elseif ($env:DUYTAI_TIMESTAMP_URL) { $env:DUYTAI_TIMESTAMP_URL } else { "" }
$signingCert = $null
$tempPfxPath = $null

try {
    # 1. Load CI / Commercial Code-Signing PFX provided via secrets
    if ($env:DUYTAI_WIN_PFX_BASE64) {
        if (-not $env:DUYTAI_WIN_PFX_PASSWORD) {
            throw "DUYTAI_WIN_PFX_PASSWORD must be set when DUYTAI_WIN_PFX_BASE64 is provided."
        }
        $tempPfxPath = Join-Path ([System.IO.Path]::GetTempPath()) ("duytai-sign-" + [Guid]::NewGuid().ToString("N") + ".pfx")
        [System.IO.File]::WriteAllBytes($tempPfxPath, [Convert]::FromBase64String($env:DUYTAI_WIN_PFX_BASE64))
        $pfxPass = ConvertTo-SecureString -String $env:DUYTAI_WIN_PFX_PASSWORD -Force -AsPlainText
        $signingCert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2(
            $tempPfxPath,
            $pfxPass,
            [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet -bor [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::Exportable
        )
        if (-not $tsUrl) { $tsUrl = "http://timestamp.digicert.com" }
    } elseif ($AllowSelfSignedDev) {
        # 2. Explicit local developer self-signed mode (never touches system Root CA trust store)
        $signingCert = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert -ErrorAction SilentlyContinue |
            Where-Object { $_.Subject -like "*DOANDUY*" -and $_.NotAfter -gt (Get-Date).AddDays(30) } |
            Select-Object -First 1
        if (-not $signingCert) {
            $signingCert = New-SelfSignedCertificate `
                -Type CodeSigningCert `
                -Subject "CN=DOANDUY Software (Duytai 64-Bit Dev), O=DOANDUY Software, C=VN" `
                -KeyAlgorithm RSA `
                -KeyLength 2048 `
                -HashAlgorithm "SHA256" `
                -KeyExportPolicy NonExportable `
                -KeyUsage DigitalSignature `
                -NotAfter (Get-Date).AddYears(2) `
                -CertStoreLocation "Cert:\CurrentUser\My"
        }
    } else {
        Write-Host "[Authenticode] No DUYTAI_WIN_PFX_BASE64 configured; skipping Authenticode signing (safe unsigned build)." -ForegroundColor Yellow
        exit 0
    }

    # 3. Sign all target binaries with SHA-256 and optional RFC 3161 timestamping
    foreach ($target in $TargetPaths) {
        if (-not (Test-Path $target)) { continue }
        try { Unblock-File -Path $target -ErrorAction SilentlyContinue } catch {}

        if ($tsUrl) {
            try {
                Set-AuthenticodeSignature -FilePath $target -Certificate $signingCert -HashAlgorithm SHA256 -IncludeChain All -TimestampServer $tsUrl -ErrorAction Stop | Out-Null
            } catch {
                Write-Warning "Timestamping via $tsUrl failed; signing without timestamp: $($_.Exception.Message)"
                Set-AuthenticodeSignature -FilePath $target -Certificate $signingCert -HashAlgorithm SHA256 -IncludeChain All -ErrorAction Stop | Out-Null
            }
        } else {
            Set-AuthenticodeSignature -FilePath $target -Certificate $signingCert -HashAlgorithm SHA256 -IncludeChain All -ErrorAction Stop | Out-Null
        }

        $verify = Get-AuthenticodeSignature -FilePath $target
        Write-Host "[Authenticode] Signed $(Split-Path -Leaf $target) -> Status: $($verify.Status) | Thumbprint: $($verify.SignerCertificate.Thumbprint)" -ForegroundColor Green
    }
} finally {
    if ($tempPfxPath -and (Test-Path $tempPfxPath)) {
        Remove-Item -Path $tempPfxPath -Force -ErrorAction SilentlyContinue
    }
}
# [/VERIFIED-GOLDEN]
