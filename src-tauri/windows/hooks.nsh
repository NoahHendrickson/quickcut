; 1.5.3 used a different product name. Both it and Clipster through 1.10.0
; installed the same binary, sometimes under a user-selected directory.
!define LEGACY_UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\QuickCut"
!define LEGACY_EXE "quickcut.exe"
!define LEGACY_OPEN "Software\Classes\Applications\${LEGACY_EXE}\shell\open\command"
!define PINS "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar"
Var LegacyProduct
Var LegacyBinary
Var PinSearch
Var PinName

!macro NSIS_HOOK_PREINSTALL
  ReadRegStr $0 SHCTX "${LEGACY_UNINSTALL}" "UninstallString"
  ReadRegStr $1 SHCTX "${MANUKEY}\QuickCut" ""
  ReadRegStr $2 SHCTX "${UNINSTKEY}" "UninstallString"
  ${If} $0 != ""
  ${AndIf} $1 != ""
  ${AndIf} ${FileExists} "$1\${LEGACY_EXE}"
    ; Don't take over a separate install if both products are present.
    ${If} $2 == ""
    ${OrIf} $1 == $INSTDIR
      StrCpy $LegacyProduct 1
      StrCpy $3 $INSTDIR
      StrCpy $INSTDIR $1
      SetOutPath $INSTDIR
      ${If} $3 != $INSTDIR
        RMDir $3 ; only if the directory just created by Tauri is empty
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ; Tauri's own running-app check only looks at the new filename.
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "MainBinaryName"
  ${If} $LegacyProduct == 1
  ${OrIf} $0 == "${LEGACY_EXE}"
    StrCpy $LegacyBinary 1
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${LEGACY_EXE}" "${PRODUCTNAME}"
  ${EndIf}
!macroend

; Keep the .lnk itself (including arguments and the taskbar's name for it).
; Tauri may already have changed the target, but the app ID still needs updating.
!macro MIGRATE_LINK link
  !insertmacro IsShortcutTarget "${link}" "$INSTDIR\${LEGACY_EXE}"
  Pop $0
  ${If} $0 = 1
    !insertmacro SetShortcutTarget "${link}" "$INSTDIR\${MAINBINARYNAME}.exe"
  ${EndIf}
  !insertmacro IsShortcutTarget "${link}" "$INSTDIR\${MAINBINARYNAME}.exe"
  Pop $0
  ${If} $0 = 1
    !insertmacro SetLnkAppUserModelId "${link}"
  ${EndIf}
!macroend

!macro MIGRATE_SHORTCUT folder
  ${If} $LegacyProduct == 1
    !insertmacro IsShortcutTarget "${folder}\QuickCut.lnk" "$INSTDIR\${LEGACY_EXE}"
    Pop $0
    ${If} $0 = 1
      ${If} ${FileExists} "${folder}\${PRODUCTNAME}.lnk"
        !insertmacro IsShortcutTarget "${folder}\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
        Pop $0
        ${If} $0 = 1
          Delete "${folder}\QuickCut.lnk"
        ${Else}
          !insertmacro MIGRATE_LINK "${folder}\QuickCut.lnk"
        ${EndIf}
      ${Else}
        Rename "${folder}\QuickCut.lnk" "${folder}\${PRODUCTNAME}.lnk"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  !insertmacro MIGRATE_LINK "${folder}\${PRODUCTNAME}.lnk"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $LegacyBinary == 1
    !insertmacro MIGRATE_SHORTCUT "$SMPROGRAMS"
    !insertmacro MIGRATE_SHORTCUT "$DESKTOP"
    FindFirst $PinSearch $PinName "${PINS}\*.lnk"
    ${While} $PinName != ""
      !insertmacro MIGRATE_LINK "${PINS}\$PinName"
      FindNext $PinSearch $PinName
    ${EndWhile}
    FindClose $PinSearch
    ; Tauri registers the Video class. "Open with" can also have recorded
    ; an executable-specific command. Keep that choice working without
    ; touching Windows' protected UserChoice or another install's command.
    ReadRegStr $0 SHCTX "${LEGACY_OPEN}" ""
    ${If} $0 == '"$INSTDIR\${LEGACY_EXE}" "%1"'
      WriteRegStr SHCTX "${LEGACY_OPEN}" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
    ${EndIf}
    ; Tauri only removes the previous binary for a same-product upgrade.
    ${If} ${FileExists} "$INSTDIR\${LEGACY_EXE}"
      Delete /REBOOTOK "$INSTDIR\${LEGACY_EXE}"
    ${EndIf}
  ${EndIf}
  ${If} $LegacyProduct == 1
    DeleteRegKey SHCTX "${LEGACY_UNINSTALL}"
    DeleteRegKey SHCTX "${MANUKEY}\QuickCut"
  ${EndIf}
  ; Explorer needs the notifications from a native process (src/icons.rs).
  ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --refresh-icons'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ReadRegStr $0 SHCTX "${LEGACY_OPEN}" ""
  ${If} $UpdateMode != 1
  ${AndIf} $0 == '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
    DeleteRegValue SHCTX "${LEGACY_OPEN}" ""
  ${EndIf}
!macroend
