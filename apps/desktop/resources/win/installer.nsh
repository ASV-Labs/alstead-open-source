; Alstead Workshop custom NSIS hooks:
; 1. Default fresh per-user installs to `%LOCALAPPDATA%\Programs\Alstead Workshop`
;    inside `customInit` (which electron-builder invokes immediately after
;    `initMultiUser` in oneClick installers), while preserving existing installs
;    on upgrade and honoring an explicit `/D=` override.
; 2. Populate `InstallLocation` in the Windows Uninstall registry key so
;    Add/Remove Programs, winget, and diagnostic probes can locate the install.

!macro customInit
  !insertmacro GetDParameter $R1
  ${if} $R1 == ""
    ReadRegStr $R0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "InstallLocation"
    ${if} $R0 == ""
      ReadRegStr $R0 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "InstallLocation"
    ${endif}
    ${if} $R0 == ""
      ${if} $LOCALAPPDATA != ""
        StrCpy $INSTDIR "$LOCALAPPDATA\Programs\Alstead Workshop"
      ${endif}
    ${endif}
  ${endif}
!macroend

!macro customInstall
  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "InstallLocation" "$INSTDIR"
!macroend
