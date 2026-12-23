export const englishConnectSourceCopy = {
  sourceDemo: 'Demo simulation',
  sourceDemoBody: 'Simulated data only. No Gateway request is sent and failures never switch to this mode.',
  sourceReal: 'Real Gateway',
  sourceRealNotReady: 'Real Gateway · not ready',
  sourceRealReadyBody: 'Authenticated connection · {capabilities} capabilities · {marker}',
  sourcePendingBody: 'A paired Gateway is selected. Data access stays closed until authentication completes.',
  sourceUnavailableBody: 'No trusted Gateway session is available. Data access is closed.',
  rotateSshKey: 'Rotate SSH key',
  errorSshKeyProvisioning: 'SSH pairing needs the phone public key installed in the dedicated Windows account before connecting. Configure the authorized_keys uploader and retry.',
  errorWriteOutcomeUnknown: 'A write has an unknown result. Automatic reconnect and replay stay blocked until the operation ledger is checked.',
  errorRecoveryUnavailable: 'Recovery data is unavailable, so automatic and manual route recovery stay blocked.',
  errorRecoveryFailed: 'Authorized route recovery did not complete. Check diagnostics and retry explicitly.',
  recoverRelay: 'Recover via Relay',
  recoverSsh: 'Recover via SSH',
  recoveryInProgress: 'Recovering through the selected authorized route…',
  p2pPathLabel: 'Connection path',
  p2pPathIdle: 'Waiting for connection',
  p2pPathRelay: 'Connected via Relay',
  p2pPathRelayChecking: 'Connected via Relay (checking direct path)',
  p2pPathDirect: 'Direct acceleration active',
  p2pReasonNone: 'Active path is ready.',
  p2pReasonDirectNotAttempted: 'Using Relay as the default connection.',
  p2pReasonCheckingDirect: 'Checking whether a faster direct path is available.',
  p2pReasonPolicyUnavailable: 'Direct acceleration is paused until policy is ready.',
  p2pReasonPolicyDisabled: 'Direct acceleration is turned off by service policy.',
  p2pReasonKillSwitched: 'Direct acceleration is temporarily paused by the Gateway.',
  p2pReasonPlatformUnsupported: 'This build uses Relay for reliable connectivity.',
  p2pReasonPermissionDenied: 'Local network access is unavailable, so Relay remains active.',
  p2pReasonStrictRoutePreference: 'Current route preference keeps this connection off direct acceleration.',
  p2pReasonDirectUnavailable: 'A direct path is unavailable on this network.',
  p2pReasonQualityNotBetter: 'Relay currently performs better than a direct path.',
  p2pReasonBackoffCooling: 'Waiting briefly before checking direct acceleration again.',
  p2pReasonAttemptLimitReached: 'Automatic direct checks paused until the next foreground or network update.',
  p2pReasonAppBackgrounded: 'Direct checks pause while the app is in the background.',
  p2pReasonNetworkChanged: 'Re-evaluating safely on the new network via Relay.',
  p2pReasonAuthInvalidated: 'Connection security changed; staying on Relay.',
  p2pReasonCleanupBlocked: 'Direct acceleration paused to protect connection stability.',
  p2pReasonHandoffDisabled: 'Automatic path switching is not yet enabled in this build; Relay remains in use.',
} as const;

export const chineseConnectSourceCopy: Readonly<Record<keyof typeof englishConnectSourceCopy, string>> = {
  sourceDemo: '演示模拟',
  sourceDemoBody: '仅展示模拟数据；不会发送网关请求，失败也不会切回此模式。',
  sourceReal: '真实网关',
  sourceRealNotReady: '真实网关 · 未就绪',
  sourceRealReadyBody: '已认证连接 · {capabilities} 项能力 · {marker}',
  sourcePendingBody: '已选择配对网关；认证完成前保持关闭数据访问。',
  sourceUnavailableBody: '当前没有可信的网关会话，数据访问已关闭。',
  rotateSshKey: '轮换 SSH 密钥',
  errorSshKeyProvisioning: 'SSH 配对需要先将手机公钥安装到专用 Windows 账号，再发起连接。请配置 authorized_keys 上传器后重试。',
  errorWriteOutcomeUnknown: '写入结果未知；核对操作账本前，自动重连与自动重放保持阻断。',
  errorRecoveryUnavailable: '恢复数据不可用，自动与人工路由恢复都保持阻断。',
  errorRecoveryFailed: '已授权路由恢复未完成；请检查诊断并显式重试。',
  recoverRelay: '通过 Relay 恢复',
  recoverSsh: '通过 SSH 恢复',
  recoveryInProgress: '正在通过所选已授权路由恢复…',
  p2pPathLabel: '连接路径',
  p2pPathIdle: '等待连接',
  p2pPathRelay: '正在通过中继连接',
  p2pPathRelayChecking: '正在通过中继连接（后台评估直连）',
  p2pPathDirect: '已直连加速',
  p2pReasonNone: '当前路径已就绪。',
  p2pReasonDirectNotAttempted: '默认通过中继保持稳定连接。',
  p2pReasonCheckingDirect: '正在后台评估是否有更快的直连路径。',
  p2pReasonPolicyUnavailable: '策略未就绪，暂保持中继连接。',
  p2pReasonPolicyDisabled: '当前服务策略未开启直连加速。',
  p2pReasonKillSwitched: '网关已暂停直连加速，保持中继连接。',
  p2pReasonPlatformUnsupported: '当前版本使用中继以保证稳定连接。',
  p2pReasonPermissionDenied: '未获得本地网络访问权限，继续使用中继连接。',
  p2pReasonStrictRoutePreference: '当前路由偏好保持非直连路径。',
  p2pReasonDirectUnavailable: '当前网络暂无法建立直连，已自动保持中继。',
  p2pReasonQualityNotBetter: '当前中继体验更稳定，已保持中继连接。',
  p2pReasonBackoffCooling: '将在稍后再次评估直连加速。',
  p2pReasonAttemptLimitReached: '已暂停自动直连评估，将在下次回到前台或网络变化时恢复。',
  p2pReasonAppBackgrounded: '应用在后台时已暂停直连评估。',
  p2pReasonNetworkChanged: '网络已变化，正通过中继安全保持连接。',
  p2pReasonAuthInvalidated: '连接安全状态已更新，继续使用中继。',
  p2pReasonCleanupBlocked: '为保护连接稳定性，已暂停直连加速。',
  p2pReasonHandoffDisabled: '当前版本尚未启用自动切换，继续使用中继连接。',
};

export const englishMoreDataSourceCopy = {
  dataMode: 'Data source',
  realMode: 'Real Gateway',
  demoMode: 'Demo simulation',
} as const;

export const chineseMoreDataSourceCopy: Readonly<
  Record<keyof typeof englishMoreDataSourceCopy, string>
> = {
  dataMode: '数据来源',
  realMode: '真实网关',
  demoMode: '演示模拟',
};

export const englishWorkStateCopy = {
  offlineTitle: 'Work is offline',
  offlineBody: 'Cached hosts and sessions stay visible and read-only until the Gateway reconnects.',
  revokedTitle: 'Gateway access was revoked',
  revokedBody: 'This device can no longer read work from the Gateway.',
  permissionTitle: 'Work access is not granted',
  permissionBody: 'This device does not have permission to read Gateway work.',
  unsupportedTitle: 'Work is unavailable',
  unsupportedBody: 'This Gateway does not expose the mobile work projection.',
  incompatibleTitle: 'Gateway is incompatible',
  incompatibleBody: 'The Gateway and app could not agree on a compatible mobile protocol.',
  noGatewayTitle: 'No Gateway connected',
  noGatewayBody: 'Pair or connect a Windows Gateway to load real work.',
  resyncLabel: 'Refreshing the authoritative work snapshot',
} as const;

export const chineseWorkStateCopy: Readonly<
  Record<keyof typeof englishWorkStateCopy, string>
> = {
  offlineTitle: '工作页当前离线',
  offlineBody: '网关重连前，缓存的主机与会话仍可见且只读。',
  revokedTitle: '网关访问已撤销',
  revokedBody: '此设备已无法从网关读取工作内容。',
  permissionTitle: '未授予工作访问权限',
  permissionBody: '此设备没有读取网关工作的权限。',
  unsupportedTitle: '当前网关不支持工作页',
  unsupportedBody: '网关未公开移动端工作投影。',
  incompatibleTitle: '网关版本不兼容',
  incompatibleBody: '网关与应用无法协商兼容的移动协议。',
  noGatewayTitle: '尚未连接网关',
  noGatewayBody: '请先配对或连接 Windows 网关以载入真实工作内容。',
  resyncLabel: '正在刷新权威工作快照',
};

export const englishProductionEntryCopy = {
  sourceUnknownTitle: 'Gateway result is unknown',
  sourceUnknownBody:
    'The real Gateway did not confirm this view. No sample data was substituted and the result is not assumed empty.',
  demoPreviewDisabledTitle: 'Demo preview is disabled',
  demoPreviewDisabledBody:
    'This build only accepts real Gateway data. Demo fixtures require an explicit development demo build.',
  entryNotConnectedTitle: 'This entry is not connected in production',
  entryNotConnectedBody:
    'No production mobile adapter exists for this entry yet. No sample data is shown; the gap remains tracked by its original issue.',
  trackedBy: 'Tracked by {issue}',
} as const;

export const chineseProductionEntryCopy: Readonly<
  Record<keyof typeof englishProductionEntryCopy, string>
> = {
  sourceUnknownTitle: '网关结果未知',
  sourceUnknownBody: '真实网关未确认此视图；未替换为样例数据，也不会把它视为空结果。',
  demoPreviewDisabledTitle: '演示预览已禁用',
  demoPreviewDisabledBody: '此构建只接受真实网关数据；演示夹具仅在显式开发演示构建中启用。',
  entryNotConnectedTitle: '该入口尚未接入生产实现',
  entryNotConnectedBody: '当前尚无生产移动协议适配器，不展示样例数据；缺口仍由原 Issue 跟踪。',
  trackedBy: '由 {issue} 跟踪',
};
