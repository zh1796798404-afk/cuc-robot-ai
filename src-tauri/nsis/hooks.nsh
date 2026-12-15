; Modern clean branding & zero-clutter install progress for cuc robot AI
BrandingText "cuc robot AI版 · v1.0beta"
ShowInstDetails nevershow

!macro NSIS_HOOK_PREINSTALL
  SetDetailsView hide
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Flush Windows Explorer shell icon cache so Desktop & Start Menu icons render immediately
  System::Call 'shell32.dll::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend
