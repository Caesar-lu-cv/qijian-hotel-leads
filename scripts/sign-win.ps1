param(
  [string[]]$Path = @(),
  [string]$Subject = 'CN=Caesar',
  [string]$TimestampServer = 'http://timestamp.digicert.com'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

# electron-builder has no certificate configured, so the Setup exe is signed after packaging.
# Default: sign the Setup exe in the newest release* directory.
if (-not $Path -or $Path.Count -eq 0) {
  $release = Get-ChildItem $root -Directory -Filter 'release*' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $release) { throw 'No release* directory found' }
  $setup = Get-ChildItem $release.FullName -Filter '*-Caesar-Setup.exe' | Select-Object -First 1
  if (-not $setup) { throw "Setup exe not found in $($release.FullName)" }
  $Path = @($setup.FullName)
}

$cert = Get-ChildItem Cert:\CurrentUser\My | Where-Object {
  $_.Subject -eq $Subject -and $_.HasPrivateKey -and $_.EnhancedKeyUsageList.ObjectId -contains '1.3.6.1.5.5.7.3.3'
} | Select-Object -First 1
if (-not $cert) { throw "Code signing certificate not found: $Subject" }

foreach ($f in $Path) {
  $full = (Resolve-Path $f).Path
  Set-AuthenticodeSignature -FilePath $full -Certificate $cert -HashAlgorithm SHA256 -TimestampServer $TimestampServer | Out-Null
  $s = Get-AuthenticodeSignature $full
  if (-not $s.SignerCertificate -or $s.SignerCertificate.Subject -ne $Subject) { throw "Sign failed: $full ($($s.Status) $($s.StatusMessage))" }
  if (-not $s.TimeStamperCertificate) { throw "Timestamp failed: $full ($($s.StatusMessage))" }
  $hash = (Get-FileHash $full -Algorithm SHA256).Hash
  Write-Output ("SIGNED {0}`n  Status={1} (self-signed root not trusted -> UnknownError, same as 1.8.6-1.8.10)`n  Signer={2} Thumbprint={3}`n  Timestamp={4}`n  SHA256={5}" -f $full, $s.Status, $s.SignerCertificate.Subject, $s.SignerCertificate.Thumbprint, $s.TimeStamperCertificate.Subject, $hash)
}
