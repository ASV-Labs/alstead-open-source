; Alstead Workshop custom NSIS hooks:
; 1. Default fresh per-user installs to `%LOCALAPPDATA%\Programs\Alstead Workshop`
;    inside `customInstallMode` (runs after electron-builder's multiUser init so
;    it is not overwritten back to `Programs\haven`), while preserving existing
;    installs on upgrade.
; 2. Populate `InstallLocation` in the Windows Uninstall registry key so
;    Add/Remove Programs, winget, and diagnostic probes can locate the install.

!macro customInstallMode
  ReadRegStr $R0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${if} $R0 == ""
    ReadRegStr $R0 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "InstallLocation"
  ${endif}
  ${if} $R0 == ""
    ${if} $LOCALAPPDATA != ""
      StrCpy $INSTDIR "$LOCALAPPDATA\Programs\Alstead Workshop"
    ${endif}
  ${endif}
!macroend

!macro customInstall
  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "InstallLocation" "$INSTDIR"
!macroend
