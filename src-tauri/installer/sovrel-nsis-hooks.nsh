; Sovrel NSIS installer hooks (Tauri v2 bundle.windows.nsis.installerHooks)
; Silent-install safe: logs Sovrel's core capabilities during installation without
; blocking unattended/CI installations with modal prompts.

LangString SovrelHookInstallBanner ${LANG_ENGLISH} "Installing Sovrel — Native Multi-Agent Engineering Workbench"
LangString SovrelHookInstallBanner ${LANG_SIMPCHINESE} "正在安装 Sovrel - 原生多智能体工程工作台"
LangString SovrelHookFeatureMultiCli ${LANG_ENGLISH} "  [1/4] Multi-CLI Native Sovereignty: Codex + Claude Code + AGY in one workspace"
LangString SovrelHookFeatureMultiCli ${LANG_SIMPCHINESE} "  [1/4] 多 CLI 原生自主：在同一工作区内使用 Codex + Claude Code + AGY"
LangString SovrelHookFeatureSshMobile ${LANG_ENGLISH} "  [2/4] Cross-Host SSH & Mobile PWA: seamless remote orchestration across devices"
LangString SovrelHookFeatureSshMobile ${LANG_SIMPCHINESE} "  [2/4] 跨主机 SSH 与移动 PWA：跨设备无缝远程编排"
LangString SovrelHookFeatureUsage ${LANG_ENGLISH} "  [3/4] Real-Time Usage & Quota Insights: live token ledger & remaining window tracking"
LangString SovrelHookFeatureUsage ${LANG_SIMPCHINESE} "  [3/4] 实时用量与配额洞察：实时令牌账本与剩余窗口追踪"
LangString SovrelHookFeaturePlugins ${LANG_ENGLISH} "  [4/4] Zero-Code-Risk Plugins: declarative sovrel-plugin-v2 ecosystem & starter packs"
LangString SovrelHookFeaturePlugins ${LANG_SIMPCHINESE} "  [4/4] 零代码风险插件：声明式 sovrel-plugin-v2 生态与入门包"
LangString SovrelHookStoppingRunning ${LANG_ENGLISH} "Stopping running Sovrel desktop app and managed gateway before upgrade..."
LangString SovrelHookStoppingRunning ${LANG_SIMPCHINESE} "正在停止运行中的 Sovrel 桌面应用和托管网关，准备覆盖升级..."
LangString SovrelHookRefreshingGateway ${LANG_ENGLISH} "Refreshing bundled gateway payload in $INSTDIR\gateway..."
LangString SovrelHookRefreshingGateway ${LANG_SIMPCHINESE} "正在刷新 $INSTDIR\gateway 中的内置网关文件..."
LangString SovrelHookInstallComplete ${LANG_ENGLISH} "Sovrel installation complete. Launch Sovrel to start the 4-step guided onboarding."
LangString SovrelHookInstallComplete ${LANG_SIMPCHINESE} "Sovrel 安装完成。启动 Sovrel 开始四步引导设置。"
LangString SovrelHookPreUninstall ${LANG_ENGLISH} "Removing Sovrel desktop binaries (user workspaces and local CLI profiles remain intact)."
LangString SovrelHookPreUninstall ${LANG_SIMPCHINESE} "正在移除 Sovrel 桌面二进制文件（用户工作区和本地 CLI 配置将保持不变）。"
LangString SovrelHookPostUninstall ${LANG_ENGLISH} "Sovrel has been uninstalled."
LangString SovrelHookPostUninstall ${LANG_SIMPCHINESE} "Sovrel 已卸载。"

!macro NSIS_HOOK_PREINSTALL
  DetailPrint "$(SovrelHookInstallBanner)"
  DetailPrint "$(SovrelHookFeatureMultiCli)"
  DetailPrint "$(SovrelHookFeatureSshMobile)"
  DetailPrint "$(SovrelHookFeatureUsage)"
  DetailPrint "$(SovrelHookFeaturePlugins)"

  ; Gracefully close any running Sovrel desktop process and its managed gateway
  ; tree so in-place overwrite upgrades never block on locked binaries.
  ; nsExec::Exec suppresses OS-localized taskkill output from the Details pane.
  DetailPrint "$(SovrelHookStoppingRunning)"
  nsExec::Exec 'taskkill /IM "ai-agent-workspace.exe" /T'
  Pop $0
  nsExec::Exec 'taskkill /IM "Sovrel.exe" /T'
  Pop $0
  Sleep 700
  nsExec::Exec 'taskkill /IM "ai-agent-workspace.exe" /T /F'
  Pop $0
  nsExec::Exec 'taskkill /IM "Sovrel.exe" /T /F'
  Pop $0

  ; Remove stale bundled gateway files prior to copying the new release payload.
  ; User workspaces, profiles, and AppData remain completely intact.
  ${If} ${FileExists} "$INSTDIR\gateway\*.*"
    DetailPrint "$(SovrelHookRefreshingGateway)"
    RMDir /r "$INSTDIR\gateway"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "$(SovrelHookInstallComplete)"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  DetailPrint "$(SovrelHookPreUninstall)"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DetailPrint "$(SovrelHookPostUninstall)"
!macroend
