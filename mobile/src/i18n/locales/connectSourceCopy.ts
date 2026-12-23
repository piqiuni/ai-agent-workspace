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
