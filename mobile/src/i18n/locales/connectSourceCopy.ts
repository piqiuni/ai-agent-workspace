export const englishConnectSourceCopy = {
  sourceDemo: 'Demo simulation',
  sourceDemoBody: 'Simulated data only. No Gateway request is sent and failures never switch to this mode.',
  sourceReal: 'Real Gateway',
  sourceRealNotReady: 'Real Gateway · not ready',
  sourceRealReadyBody: 'Authenticated connection · {capabilities} capabilities · {marker}',
  sourcePendingBody: 'A paired Gateway is selected. Data access stays closed until authentication completes.',
  sourceUnavailableBody: 'No trusted Gateway session is available. Data access is closed.',
} as const;

export const chineseConnectSourceCopy: Readonly<Record<keyof typeof englishConnectSourceCopy, string>> = {
  sourceDemo: '演示模拟',
  sourceDemoBody: '仅展示模拟数据；不会发送网关请求，失败也不会切回此模式。',
  sourceReal: '真实网关',
  sourceRealNotReady: '真实网关 · 未就绪',
  sourceRealReadyBody: '已认证连接 · {capabilities} 项能力 · {marker}',
  sourcePendingBody: '已选择配对网关；认证完成前保持关闭数据访问。',
  sourceUnavailableBody: '当前没有可信的网关会话，数据访问已关闭。',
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
