# Baut alles, was ein Release braucht, und legt es nach dist\:
#   NeoBinz-Setup-X.Y.Z.exe, neobinz_X.Y.Z_amd64.deb, neobinz-X.Y.Z-linux-x64.tar.gz, SHA256SUMS
# Die Version steht nur in rust\Cargo.toml. Ablauf eines Releases: README.md, Abschnitt „Release veröffentlichen“.
#   powershell -ExecutionPolicy Bypass -File build\build-release.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $root 'dist'
$version = (Select-String -Path (Join-Path $root 'rust\Cargo.toml') -Pattern '^version\s*=\s*"([^"]+)"').Matches[0].Groups[1].Value
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "Version '$version' ist nicht X.Y.Z" }
$files = "NeoBinz-Setup-$version.exe", "neobinz_${version}_amd64.deb", "neobinz-$version-linux-x64.tar.gz"
New-Item -ItemType Directory -Force $dist | Out-Null
foreach ($f in $files + 'SHA256SUMS') { $p = Join-Path $dist $f; if (Test-Path $p) { Remove-Item $p } }

# Linux nebenher, Windows im Vordergrund
$env:MSYS_NO_PATHCONV = '1'
$wslRoot = (& wsl.exe -e wslpath -u ($root -replace '\\', '/')).Trim()
$linux = Start-Job { param($r) & wsl.exe -e sh "$r/build/linux/build-linux-rust.sh"; if ($LASTEXITCODE -ne 0) { throw "Linux-Pakete fehlgeschlagen ($LASTEXITCODE)" } } -ArgumentList $wslRoot
try { & (Join-Path $PSScriptRoot 'build-windows-rust.ps1') }
finally {
  Wait-Job $linux | Out-Null
  $ErrorActionPreference = 'Continue'
  Receive-Job $linux
  $ErrorActionPreference = 'Stop'
}
if ($linux.State -ne 'Completed') { throw 'Linux-Pakete fehlgeschlagen' }

$lines = foreach ($f in $files) {
  $p = Join-Path $dist $f
  if (-not (Test-Path $p)) { throw "$f fehlt" }
  '{0}  {1}' -f (Get-FileHash $p -Algorithm SHA256).Hash.ToLower(), $f
}
[IO.File]::WriteAllText((Join-Path $dist 'SHA256SUMS'), ($lines -join "`n") + "`n", (New-Object Text.UTF8Encoding $false))
Write-Host "Release $version vollständig in $dist"
$lines | ForEach-Object { Write-Host "  $_" }
