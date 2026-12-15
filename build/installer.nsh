; Adds "Open with FolderMap" to Explorer's right-click menu (current user only), and removes it on uninstall.

!macro customInstall
  ; right-click on a folder
  WriteRegStr HKCU "Software\Classes\Directory\shell\FolderMap" "" "Open with FolderMap"
  WriteRegStr HKCU "Software\Classes\Directory\shell\FolderMap" "Icon" "$INSTDIR\FolderMap.exe,0"
  WriteRegStr HKCU "Software\Classes\Directory\shell\FolderMap\command" "" '"$INSTDIR\FolderMap.exe" "%1"'
  ; right-click on the empty space inside a folder
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\FolderMap" "" "Open with FolderMap"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\FolderMap" "Icon" "$INSTDIR\FolderMap.exe,0"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\FolderMap\command" "" '"$INSTDIR\FolderMap.exe" "%V"'
  ; right-click on a drive
  WriteRegStr HKCU "Software\Classes\Drive\shell\FolderMap" "" "Open with FolderMap"
  WriteRegStr HKCU "Software\Classes\Drive\shell\FolderMap" "Icon" "$INSTDIR\FolderMap.exe,0"
  WriteRegStr HKCU "Software\Classes\Drive\shell\FolderMap\command" "" '"$INSTDIR\FolderMap.exe" "%1"'
!macroend

!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\Directory\shell\FolderMap"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\FolderMap"
  DeleteRegKey HKCU "Software\Classes\Drive\shell\FolderMap"
!macroend
