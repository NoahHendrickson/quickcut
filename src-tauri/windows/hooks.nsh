; Clipster was called QuickCut up to 1.5.3. Tauri's installer finds an earlier install by
; product name, so on its own it would put Clipster next to QuickCut, without shortcuts
; (updates don't create any), and the old shortcuts would keep opening the old version.
; These hooks update the QuickCut install in place instead. The exe is still quickcut.exe,
; so taskbar pins and file associations keep working.

!define QUICKCUT_UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\QuickCut"

; The folder of the QuickCut install that is becoming Clipster, or "".
Var QuickCutDir

!macro NSIS_HOOK_PREINSTALL
  StrCpy $QuickCutDir ""
  ReadRegStr $0 SHCTX "${QUICKCUT_UNINSTKEY}" "UninstallString"
  ReadRegStr $1 SHCTX "${MANUKEY}\QuickCut" ""
  ReadRegStr $2 SHCTX "${UNINSTKEY}" "UninstallString"
  ${If} $0 != ""
  ${AndIf} $1 != ""
  ${AndIf} ${FileExists} "$1\${MAINBINARYNAME}.exe"
    ; With Clipster installed somewhere else already, leave QuickCut alone.
    ${If} $2 == ""
    ${OrIf} $1 == $INSTDIR
      StrCpy $QuickCutDir $1
      StrCpy $2 $INSTDIR
      StrCpy $INSTDIR $QuickCutDir
      SetOutPath $INSTDIR
      ${If} $2 != $INSTDIR
        RMDir $2 ; the new folder, which the installer just made (only goes if empty)
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro RENAME_QUICKCUT_SHORTCUT folder
  !insertmacro IsShortcutTarget "${folder}\QuickCut.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
  Pop $0
  ${If} $0 = 1
    ${If} ${FileExists} "${folder}\${PRODUCTNAME}.lnk"
      Delete "${folder}\QuickCut.lnk"
    ${Else}
      Rename "${folder}\QuickCut.lnk" "${folder}\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}
!macroend

; Windows remembers the icon of an exe by its path, so after an update a taskbar pin kept
; showing the old icon. Tell it about the exe, the pin and icons in general: the taskbar only
; redraws a pin after all three (tested one by one on Windows Server 2025, which has Windows
; 11's taskbar). A pin keeps the name it was made with.
!macro REFRESH_PIN name
  StrCpy $0 "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\${name}.lnk"
  ${If} ${FileExists} $0
    System::Call 'shell32::SHChangeNotify(i 0x2000, i 0x1005, w r0, p 0)' ; SHCNE_UPDATEITEM, SHCNF_PATHW | SHCNF_FLUSH
  ${EndIf}
!macroend

!macro REFRESH_ICONS
  StrCpy $0 "$INSTDIR\${MAINBINARYNAME}.exe"
  System::Call 'shell32::SHChangeNotify(i 0x2000, i 0x1005, w r0, p 0)'
  !insertmacro REFRESH_PIN "QuickCut"
  !insertmacro REFRESH_PIN "${PRODUCTNAME}"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)' ; SHCNE_ASSOCCHANGED, SHCNF_FLUSH
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $QuickCutDir != ""
    !insertmacro RENAME_QUICKCUT_SHORTCUT "$SMPROGRAMS"
    !insertmacro RENAME_QUICKCUT_SHORTCUT "$DESKTOP"
    DeleteRegKey SHCTX "${QUICKCUT_UNINSTKEY}"
    DeleteRegKey SHCTX "${MANUKEY}\QuickCut"
  ${EndIf}
  !insertmacro REFRESH_ICONS
!macroend
