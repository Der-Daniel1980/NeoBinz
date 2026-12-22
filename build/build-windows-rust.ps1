# Baut dist\NeoBinz-Setup-<Version>.exe aus der Rust-Ausgabe (eine einzige neobinz.exe, keine Node-Laufzeit).
# Benötigt: WSL mit Rust-Werkzeugkette (rust\tools\cargo-win.sh), .NET Framework 4.x (csc.exe, in Windows enthalten),
# optional 7-Zip und nzb-monkey-go (werden mitgeliefert).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$cargoVer = (Select-String -Path (Join-Path $root 'rust\Cargo.toml') -Pattern '^version\s*=\s*"([^"]+)"').Matches[0].Groups[1].Value
if ($cargoVer -ne $version) { throw "Versionen passen nicht: package.json $version, rust\Cargo.toml $cargoVer" }
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw "csc.exe nicht gefunden ($csc)" }
$win = Join-Path $PSScriptRoot 'windows'
$out = Join-Path $root 'dist\win-rust'
$stage = Join-Path $out 'stage'

Write-Host "NeoBinz $version (Rust) – Windows-Installer wird gebaut"
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
New-Item -ItemType Directory -Force $stage | Out-Null

# 1. Programm bauen (Release, x86_64-pc-windows-gnu über zig)
$env:MSYS_NO_PATHCONV = '1'
$wslRoot = (& wsl.exe -e wslpath -u ($root -replace '\\', '/')).Trim()
if (-not $wslRoot) { throw 'WSL-Pfad des Projekts nicht ermittelbar' }
& wsl.exe -e bash -c "'$wslRoot/rust/tools/cargo-win.sh' rel build --release -p neobinz && cp ~/nbt-rel-win/x86_64-pc-windows-gnu/release/neobinz.exe '$wslRoot/dist/win-rust/stage/NeoBinz.exe'"
if ($LASTEXITCODE -ne 0) { throw 'cargo build fehlgeschlagen' }
$exe = Join-Path $stage 'NeoBinz.exe'
$built = (& $exe --version | Out-String).Trim()
if ($built -ne $version) { throw "neobinz.exe meldet Version '$built', erwartet $version" }
$ico = Join-Path $PSScriptRoot 'neobinz.ico'

# 2. Werkzeuge: par2 (par2cmdline-turbo, mehrkernfähig) und 7-Zip – neben neobinz.exe in tools\
New-Item -ItemType Directory -Force (Join-Path $stage 'tools\par2'), (Join-Path $stage 'tools\7zip') | Out-Null
Copy-Item (Join-Path $root 'tools\par2\*') (Join-Path $stage 'tools\par2')
$sevenZip = Join-Path $env:ProgramFiles '7-Zip'
if (Test-Path (Join-Path $sevenZip '7z.exe')) {
  Copy-Item (Join-Path $sevenZip '7z.exe'), (Join-Path $sevenZip '7z.dll'), (Join-Path $sevenZip 'License.txt') (Join-Path $stage 'tools\7zip')
} else { Write-Warning '7-Zip nicht gefunden – Installer enthält kein 7-Zip.' }

# 3. NZB-Monkey (nzb-monkey-go, MIT)
$monkeySrc = $env:NEOBINZ_NZBMONKEY_EXE
if (-not $monkeySrc) { $monkeySrc = Join-Path $env:ProgramFiles 'NZBMonkey\nzb-monkey-go.exe' }
if (Test-Path $monkeySrc) {
  $mk = Join-Path $stage 'nzbmonkey'
  New-Item -ItemType Directory -Force $mk | Out-Null
  Copy-Item $monkeySrc (Join-Path $mk 'nzb-monkey-go.exe')
  Copy-Item (Join-Path $win 'nzbmonkey\config.default.txt'), (Join-Path $win 'nzbmonkey\LICENSE.txt') $mk
} else { Write-Warning "nzb-monkey-go.exe nicht gefunden ($monkeySrc) – Installer enthält keinen NZB-Monkey." }
Copy-Item (Join-Path $root 'README.md') $stage
# Lizenzen: NeoBinz (MIT), Übersicht der fremden Teile und Lizenztexte der einkompilierten Bibliotheken
$lic = Join-Path $stage 'licenses'
New-Item -ItemType Directory -Force $lic | Out-Null
Copy-Item (Join-Path $root 'LICENSE') (Join-Path $lic 'LICENSE.txt')
Copy-Item (Join-Path $root 'THIRD-PARTY-LICENSES.md') $lic
Copy-Item (Join-Path $root 'rust\licenses\bibliotheken.txt'), (Join-Path $root 'rust\licenses\rust-standardbibliothek.html') $lic

# 4. Versionsnummer in die C#-Quellen und das Manifest übernehmen
$v4 = (($version -split '[^0-9]+' | Where-Object { $_ -ne '' }) + @('0','0','0','0'))[0..3] -join '.'
$gen = Join-Path $out 'src'
New-Item -ItemType Directory -Force $gen | Out-Null
foreach ($f in 'Setup.cs', 'app.manifest') {
  $txt = Get-Content (Join-Path $win $f) -Raw
  $txt = $txt -replace '(Assembly(?:File)?Version\(")[^"]*', "`${1}$v4" -replace '(public const string Version = ")[^"]*', "`${1}$version" -replace '(assemblyIdentity version=")[^"]*', "`${1}$v4"
  [System.IO.File]::WriteAllText((Join-Path $gen $f), $txt, (New-Object System.Text.UTF8Encoding $true))
}

# 5. Payload-ZIP, Uninstall.exe und Setup.exe
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = Join-Path $out 'payload.zip'
[System.IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false)
$refs = '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll', '/nowarn:0649'
$manifest = Join-Path $gen 'app.manifest'
$uninst = Join-Path $out 'Uninstall.exe'
& $csc /nologo /optimize+ /target:winexe /define:UNINSTALLER "/out:$uninst" "/win32icon:$ico" "/win32manifest:$manifest" @refs (Join-Path $gen 'Setup.cs')
if ($LASTEXITCODE -ne 0) { throw 'Kompilieren von Uninstall.exe fehlgeschlagen' }
$setup = Join-Path $root "dist\NeoBinz-Setup-$version.exe"
& $csc /nologo /optimize+ /target:winexe "/out:$setup" "/win32icon:$ico" "/win32manifest:$manifest" @refs "/resource:$zip,payload.zip" "/resource:$uninst,Uninstall.exe" (Join-Path $gen 'Setup.cs')
if ($LASTEXITCODE -ne 0) { throw 'Kompilieren von Setup.exe fehlgeschlagen' }
& (Join-Path $PSScriptRoot 'windows\check-setup.ps1') $setup

$size = [math]::Round((Get-Item $setup).Length / 1MB, 1)
Write-Host "Fertig: $setup ($size MB)"
