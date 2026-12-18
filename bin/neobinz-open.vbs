' Startet NeoBinz unter Windows ohne Konsolenfenster und übergibt optional NZB-Dateien.
' Wird von der .nzb-Dateizuordnung und der Desktop-Verknüpfung benutzt.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
cmd = "node """ & root & "\src\main.ts"""
For Each a In WScript.Arguments
  cmd = cmd & " """ & a & """"
Next
sh.Run cmd, 0, False
