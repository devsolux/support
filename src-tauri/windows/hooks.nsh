; SoluxHub finds an installed app only through this key. The installer writes it after all files, in every mode.

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\SoluxHub\Apps\${BUNDLEID}" "Version" "${VERSION}"
  WriteRegStr HKCU "Software\SoluxHub\Apps\${BUNDLEID}" "Program" "$INSTDIR\${MAINBINARYNAME}.exe"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\SoluxHub\Apps\${BUNDLEID}"
!macroend
