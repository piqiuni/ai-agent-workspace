; Sovrel NSIS installer hooks (Tauri v2 bundle.windows.nsis.installerHooks)
; Silent-install safe: logs Sovrel's core capabilities during installation without
; blocking unattended/CI installations with modal prompts.

!macro NSIS_HOOK_PREINSTALL
  DetailPrint "Installing Sovrel — Native Multi-Agent Engineering Workbench"
  DetailPrint "  [1/4] Multi-CLI Native Sovereignty: Codex + Claude Code + AGY in one workspace"
  DetailPrint "  [2/4] Cross-Host SSH & Mobile PWA: seamless remote orchestration across devices"
  DetailPrint "  [3/4] Real-Time Usage & Quota Insights: live token ledger & remaining window tracking"
  DetailPrint "  [4/4] Zero-Code-Risk Plugins: declarative sovrel-plugin-v2 ecosystem & starter packs"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "Sovrel installation complete. Launch Sovrel to start the 4-step guided onboarding."
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  DetailPrint "Removing Sovrel desktop binaries (user workspaces and local CLI profiles remain intact)."
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DetailPrint "Sovrel has been uninstalled."
!macroend
