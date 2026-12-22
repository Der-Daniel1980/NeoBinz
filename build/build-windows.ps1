# Baut dist\NeoBinz-Node-Setup-<Version>.exe (Windows-Installer, ohne externe Build-Werkzeuge).
# Benötigt: Node.js (wird als Laufzeit mitgeliefert), .NET Framework 4.x (csc.exe, in Windows enthalten),
# optional 7-Zip (wird mitgeliefert, damit Entpacken ohne Zusatzinstallation funktioniert).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw "csc.exe nicht gefunden ($csc)" }
$win = Join-Path $PSScriptRoot 'windows'
$out = Join-Path $root 'dist\win'
$stage = Join-Path $out 'stage'

Write-Host "NeoBinz $version – Windows-Installer wird gebaut"
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
New-Item -ItemType Directory -Force $stage | Out-Null

# 1. Symbol
& node (Join-Path $PSScriptRoot 'make-ico.mjs')
$ico = Join-Path $PSScriptRoot 'neobinz.ico'

# 2. Programmdateien
$app = Join-Path $stage 'app'
New-Item -ItemType Directory -Force $app | Out-Null
foreach ($d in 'src', 'ui', 'bin', 'docs') { Copy-Item -Recurse (Join-Path $root $d) (Join-Path $app $d) }
Copy-Item (Join-Path $root 'package.json'), (Join-Path $root 'README.md') $app
Copy-Item $ico (Join-Path $app 'ui\favicon.ico')

# 3. Werkzeuge: par2 (par2cmdline-turbo, mehrkernfähig) und 7-Zip
New-Item -ItemType Directory -Force (Join-Path $app 'tools\par2'), (Join-Path $app 'tools\7zip') | Out-Null
Copy-Item (Join-Path $root 'tools\par2\*') (Join-Path $app 'tools\par2')
$sevenZip = Join-Path $env:ProgramFiles '7-Zip'
if (Test-Path (Join-Path $sevenZip '7z.exe')) {
  Copy-Item (Join-Path $sevenZip '7z.exe'), (Join-Path $sevenZip '7z.dll'), (Join-Path $sevenZip 'License.txt') (Join-Path $app 'tools\7zip')
} else { Write-Warning '7-Zip nicht gefunden – Installer enthält kein 7-Zip (Entpacken braucht dann eine 7-Zip-Installation).' }

# 3b. NZB-Monkey (nzb-monkey-go, MIT) – wird mitgeliefert und von NeoBinz selbst eingerichtet
$monkeySrc = $env:NEOBINZ_NZBMONKEY_EXE
if (-not $monkeySrc) { $monkeySrc = Join-Path $env:ProgramFiles 'NZBMonkey\nzb-monkey-go.exe' }
if (Test-Path $monkeySrc) {
  $mk = Join-Path $stage 'nzbmonkey'
  New-Item -ItemType Directory -Force $mk | Out-Null
  Copy-Item $monkeySrc (Join-Path $mk 'nzb-monkey-go.exe')
  Copy-Item (Join-Path $win 'nzbmonkey\config.default.txt'), (Join-Path $win 'nzbmonkey\LICENSE.txt') $mk
} else { Write-Warning "nzb-monkey-go.exe nicht gefunden ($monkeySrc) – Installer enthält keinen NZB-Monkey (NEOBINZ_NZBMONKEY_EXE setzen)." }

# 4. Node-Laufzeit
$node = (Get-Command node).Source
New-Item -ItemType Directory -Force (Join-Path $stage 'runtime') | Out-Null
Copy-Item $node (Join-Path $stage 'runtime\node.exe')
$nodeVer = (& $node --version)
# vollständiger Lizenztext genau dieser Node-Version (nodejs.org liefert ihn im Windows-Installer nicht mit)
$nodeLic = Join-Path $PSScriptRoot "cache\node-$nodeVer-LICENSE.txt"
if (-not (Test-Path $nodeLic)) {
  New-Item -ItemType Directory -Force (Split-Path $nodeLic) | Out-Null
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  Invoke-WebRequest -UseBasicParsing "https://raw.githubusercontent.com/nodejs/node/$nodeVer/LICENSE" -OutFile "$nodeLic.tmp"
  if ((Get-Item "$nodeLic.tmp").Length -lt 50000) { throw 'Lizenztext von Node.js unvollständig' }
  Move-Item "$nodeLic.tmp" $nodeLic
}
Copy-Item $nodeLic (Join-Path $stage 'runtime\NODE-LICENSE.txt')

# 4a. Lizenzen: NeoBinz (MIT), Übersicht der fremden Teile
$lic = Join-Path $stage 'licenses'
New-Item -ItemType Directory -Force $lic | Out-Null
Copy-Item (Join-Path $root 'LICENSE') (Join-Path $lic 'LICENSE.txt')
Copy-Item (Join-Path $root 'THIRD-PARTY-LICENSES.md') $lic

# 4b. Versionsnummer aus package.json in die C#-Quellen und das Manifest übernehmen
$v4 = (($version -split '[^0-9]+' | Where-Object { $_ -ne '' }) + @('0','0','0','0'))[0..3] -join '.'
$gen = Join-Path $out 'src'
New-Item -ItemType Directory -Force $gen | Out-Null
foreach ($f in 'Launcher.cs', 'Setup.cs', 'app.manifest') {
  $txt = Get-Content (Join-Path $win $f) -Raw
  $txt = $txt -replace '(Assembly(?:File)?Version\(")[^"]*', "`${1}$v4" -replace '(public const string Version = ")[^"]*', "`${1}$version" -replace '(assemblyIdentity version=")[^"]*', "`${1}$v4"
  [System.IO.File]::WriteAllText((Join-Path $gen $f), $txt, (New-Object System.Text.UTF8Encoding $true))
}
$win = $gen

# 5. Starter NeoBinz.exe
& $csc /nologo /optimize+ /target:winexe /platform:anycpu "/out:$(Join-Path $stage 'NeoBinz.exe')" "/win32icon:$ico" "/win32manifest:$(Join-Path $win 'app.manifest')" /r:System.Windows.Forms.dll (Join-Path $win 'Launcher.cs')
if ($LASTEXITCODE -ne 0) { throw 'Kompilieren von NeoBinz.exe fehlgeschlagen' }

# 6. Payload-ZIP
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = Join-Path $out 'payload.zip'
[System.IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false)

# 7. Uninstall.exe und Setup.exe
$refs = '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll', '/nowarn:0649'
$uninst = Join-Path $out 'Uninstall.exe'
& $csc /nologo /optimize+ /target:winexe /define:UNINSTALLER "/out:$uninst" "/win32icon:$ico" "/win32manifest:$(Join-Path $win 'app.manifest')" @refs (Join-Path $win 'Setup.cs')
if ($LASTEXITCODE -ne 0) { throw 'Kompilieren von Uninstall.exe fehlgeschlagen' }
$setup = Join-Path $root "dist\NeoBinz-Node-Setup-$version.exe"
& $csc /nologo /optimize+ /target:winexe "/out:$setup" "/win32icon:$ico" "/win32manifest:$(Join-Path $win 'app.manifest')" @refs "/resource:$zip,payload.zip" "/resource:$uninst,Uninstall.exe" (Join-Path $win 'Setup.cs')
if ($LASTEXITCODE -ne 0) { throw 'Kompilieren von Setup.exe fehlgeschlagen' }
& (Join-Path $PSScriptRoot 'windows\check-setup.ps1') $setup

$size = [math]::Round((Get-Item $setup).Length / 1MB, 1)
Write-Host "Fertig: $setup ($size MB)"
