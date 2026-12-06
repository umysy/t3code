!include "StrFunc.nsh"
!define T3_INSTALLER_NSH_DIR "${__FILEDIR__}"
!ifdef BUILD_UNINSTALLER
  ${UnStrRep}
  !define T3StrRep '${UnStrRep}'
!else
  ${StrRep}
  !define T3StrRep '${StrRep}'
  Var t3AppWasRunning
!endif

!macro customAppRunningMessages
  !ifndef BUILD_UNINSTALLER
    StrCpy $t3AppWasRunning 1
  !endif
  Push $0
  Push $1
  ${If} $IsPowerShellAvailable == 0
    System::Call 'kernel32::SetEnvironmentVariable(t "T3CODE_INSTALL_DIR", t "$INSTDIR")'
    nsExec::ExecToStack /TIMEOUT=${POWERSHELL_TIMEOUT_MS} `"$PowerShellPath" -NoProfile -NonInteractive -C "Get-CimInstance -ClassName Win32_Process | Where-Object { $$_.ExecutablePath -and [IO.Path]::GetDirectoryName($$_.ExecutablePath) -eq $$env:T3CODE_INSTALL_DIR } | ForEach-Object { [IO.Path]::GetFileNameWithoutExtension($$_.ExecutablePath) } | Where-Object { $$_ -in 'T3 Code (Alpha)', 'T3 Code (Beta)', 'T3 Code (Nightly)', 'T3 Code Fork' } | Select-Object -First 1 | ForEach-Object { [Console]::Write($$_) }"`
    Pop $0
    Pop $1
    System::Call 'kernel32::SetEnvironmentVariable(t "T3CODE_INSTALL_DIR", p 0)'
    ${If} $0 == 0
      ${If} $1 == "T3 Code (Alpha)"
      ${OrIf} $1 == "T3 Code (Beta)"
      ${OrIf} $1 == "T3 Code (Nightly)"
      ${OrIf} $1 == "T3 Code Fork"
        ${T3StrRep} $appRunningMessage $appRunningMessage "${PRODUCT_NAME}" $1
        ${T3StrRep} $appClosingMessage $appClosingMessage "${PRODUCT_NAME}" $1
        ${T3StrRep} $appCannotBeClosedMessage $appCannotBeClosedMessage "${PRODUCT_NAME}" $1
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!ifndef BUILD_UNINSTALLER
Var /GLOBAL t3RollbackDir

!macro customInit
  Push $0
  Push $1
  ${If} $LOCALAPPDATA != ""
    ; Helps child processes (old-uninstaller, PowerShell); ElectronUpdater sanitizes TEMP before launch so NSIS $PLUGINSDIR is also clean.
    CreateDirectory "$LOCALAPPDATA\Temp"
    System::Call 'kernel32::SetEnvironmentVariable(t "TEMP", t "$LOCALAPPDATA\Temp")'
    System::Call 'kernel32::SetEnvironmentVariable(t "TMP", t "$LOCALAPPDATA\Temp")'
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro customBeforeUninstallOldVersion
  Push $0
  Push $1
  StrCpy $t3RollbackDir ""
  ${If} ${isUpdated}
  ${AndIf} $INSTDIR != ""
  ${AndIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${AndIf} ${FileExists} "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
    ; Release NSIS's own CWD handle on $INSTDIR (set by .onInit's `SetOutPath $INSTDIR`)
    ; so t3-update-swap.ps1 can atomically move $INSTDIR to the rollback directory.
    SetOutPath "$PLUGINSDIR"
    ; Same-volume transactional directory swap bypasses old-uninstaller.exe --updated recursive move
    ; into $PLUGINSDIR\old-install and logs Restart Manager lock holders if the rename is blocked.
    File "/oname=$PLUGINSDIR\t3-update-swap.ps1" "${T3_INSTALLER_NSH_DIR}\t3-update-swap.ps1"
    System::Call 'kernel32::SetEnvironmentVariable(t "T3CODE_INSTALL_DIR", t "$INSTDIR")'
    System::Call 'kernel32::SetEnvironmentVariable(t "T3CODE_APP_EXE", t "${APP_EXECUTABLE_FILENAME}")'
    System::Call 'kernel32::SetEnvironmentVariable(t "T3CODE_LOG_DIR", t "$LOCALAPPDATA\t3code-updater")'
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\t3-update-swap.ps1"'
    Pop $0
    Pop $1
    System::Call 'kernel32::SetEnvironmentVariable(t "T3CODE_INSTALL_DIR", p 0)'
    System::Call 'kernel32::SetEnvironmentVariable(t "T3CODE_APP_EXE", p 0)'
    System::Call 'kernel32::SetEnvironmentVariable(t "T3CODE_LOG_DIR", p 0)'
    ${If} $0 == 0
    ${AndIf} $1 != ""
      StrCpy $t3RollbackDir $1
      StrCpy $t3SkipOldUninstaller "true"
      CreateDirectory "$INSTDIR"
      SetOutPath "$INSTDIR"
    ${ElseIf} ${Silent}
      ; In silent mode, never fall through to stock uninstallOldVersion or pop a modal dialog.
      ; Old $INSTDIR is still intact so the recovery watchdog can immediately relaunch it.
      DetailPrint "T3 transactional directory swap failed ($0); aborting silent upgrade with previous install intact."
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro customAfterInstallFiles
  Push $0
  Push $1
  ${If} $t3RollbackDir != ""
    ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${AndIf} ${FileExists} "$INSTDIR\resources\app.asar"
    ${AndIf} ${FileExists} "$INSTDIR\resources\server.asar"
      ClearErrors
      FileOpen $0 "$INSTDIR\.t3-install-committed" w
      ${IfNot} ${Errors}
      ${AndIf} $0 != ""
        FileWrite $0 "ok"
        FileClose $0
      ${EndIf}
      ${IfNot} ${Errors}
      ${AndIf} ${FileExists} "$INSTDIR\.t3-install-committed"
        RMDir /r "$t3RollbackDir"
      ${Else}
        SetOutPath "$PLUGINSDIR"
        RMDir /r "$INSTDIR"
        Rename "$t3RollbackDir" "$INSTDIR"
        SetErrorLevel 2
        Quit
      ${EndIf}
    ${Else}
      ; Partial or failed extraction — release $INSTDIR cwd before restoring rollback directory.
      SetOutPath "$PLUGINSDIR"
      RMDir /r "$INSTDIR"
      Rename "$t3RollbackDir" "$INSTDIR"
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend
!endif

!macro customInstall
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    ${IfNot} ${FileExists} "$newStartMenuLink"
      !insertmacro createMenuDirectory
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ${EndIf}
  !endif

  # The template relaunches after a silent install only with --force-run, which WinGet does not pass.
  ${If} ${Silent}
  ${AndIfNot} ${isForceRun}
  ${AndIf} $t3AppWasRunning == 1
    HideWindow
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" ""
  ${EndIf}
!macroend
