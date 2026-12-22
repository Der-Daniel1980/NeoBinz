# Prüft fertige Windows-Installer: Löst jede Methode, die Setup.exe, die eingebettete Uninstall.exe und .NET-Programme
# aus payload.zip aufrufen, im .NET Framework auf. Führt nichts davon aus. Findet Setups, die mit Mono oder neuerem
# .NET kompiliert wurden und auf echtem Windows mit MissingMethodException abstürzen (0.7.2 und 0.7.3).
#   powershell -NoProfile -ExecutionPolicy Bypass -File build\windows\check-setup.ps1 dist\NeoBinz-Setup-X.Y.Z.exe
param([Parameter(Mandatory = $true, ValueFromRemainingArguments = $true)][string[]]$Path)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSEdition -eq 'Core') { throw 'Bitte mit Windows PowerShell 5.1 (powershell.exe) ausführen – nur dort gilt das .NET Framework.' }
Add-Type -AssemblyName System.IO.Compression

function Read-AllBytes($stream) { $ms = New-Object IO.MemoryStream; $stream.CopyTo($ms); return , $ms.ToArray() }

function Test-Module([Reflection.Assembly]$asm, [string]$name) {
  $ok = 0; $missing = @()
  for ($i = 1; $i -lt 0xFFFFFF; $i++) {
    try { [void]$asm.ManifestModule.ResolveMember(0x0A000000 + $i); $ok++ }
    catch {
      $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }
      if ($e -is [ArgumentOutOfRangeException]) { break }
      $missing += $e.Message
    }
  }
  foreach ($m in $missing) { Write-Host "  ${name}: FEHLT unter Windows: $m" }
  Write-Host "  ${name}: $ok Aufrufe in Ordnung, $($missing.Count) fehlerhaft"
  return ($ok -gt 0 -and $missing.Count -eq 0)
}

$good = $true
foreach ($p in $Path) {
  $file = (Resolve-Path $p).Path
  Write-Host "Prüfe $file"
  $setup = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($file))
  if (-not (Test-Module $setup 'Setup')) { $good = $false }
  $un = $setup.GetManifestResourceStream('Uninstall.exe')
  if (-not $un) { Write-Host '  Uninstall.exe fehlt im Setup'; $good = $false }
  elseif (-not (Test-Module ([Reflection.Assembly]::Load((Read-AllBytes $un))) 'Uninstall')) { $good = $false }
  $pay = $setup.GetManifestResourceStream('payload.zip')
  if (-not $pay) { Write-Host '  payload.zip fehlt im Setup'; $good = $false; continue }
  $zip = New-Object IO.Compression.ZipArchive $pay
  # Node-Ausgabe: der Starter NeoBinz.exe ist ebenfalls C#; die Rust-Ausgabe ist kein .NET-Programm
  $exe = $zip.Entries | Where-Object { $_.FullName -eq 'NeoBinz.exe' }
  if (-not $exe) { Write-Host '  NeoBinz.exe fehlt in payload.zip'; $good = $false; continue }
  $s = $exe.Open(); $bytes = Read-AllBytes $s; $s.Dispose()
  $asm = $null; try { $asm = [Reflection.Assembly]::Load($bytes) } catch { }
  if ($asm) { if (-not (Test-Module $asm 'NeoBinz.exe')) { $good = $false } } else { Write-Host '  NeoBinz.exe: kein .NET-Programm (Rust)' }
}
if (-not $good) { throw 'Das Setup läuft unter Windows nicht. Unter Windows mit csc.exe neu bauen (build\build-windows*.ps1).' }
