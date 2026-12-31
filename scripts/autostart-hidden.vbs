Dim fso, scriptDir, psScript, delayArg, shell, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
psScript = fso.BuildPath(scriptDir, "autostart-runner.ps1")

delayArg = "15"
If WScript.Arguments.Count > 0 Then
  delayArg = WScript.Arguments(0)
End If

Set shell = CreateObject("WScript.Shell")
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & psScript & """ -BootDelaySeconds " & delayArg
shell.Run cmd, 0, False
