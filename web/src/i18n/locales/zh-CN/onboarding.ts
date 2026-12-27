export const onboarding = {
  'onboarding.dialogLabel': 'Sovrel 首次启动引导向导',
  'onboarding.stepCounter': '第 {current} / {total} 步',
  'onboarding.step1.tab': '欢迎与优势',
  'onboarding.step2.tab': 'CLI 检测',
  'onboarding.step3.tab': '外观与字号',
  'onboarding.step4.tab': '快捷键上手',
  'onboarding.action.skip': '跳过引导',
  'onboarding.action.back': '上一步',
  'onboarding.action.next': '下一步',
  'onboarding.action.finish': '开始使用',
  'onboarding.action.reprobe': '重新探测',
  'onboarding.action.probing': '探测中…',

  'onboarding.step1.badge': 'Sovrel 原生多 Agent 工程工作台',
  'onboarding.step1.title': '欢迎使用 Sovrel',
  'onboarding.step1.subtitle':
    '在一个原生可控的工作台里，统一编排多编码 Agent、远端主机与声明式插件生态。',
  'onboarding.step1.pillar1.title': '原生多 CLI 主权',
  'onboarding.step1.pillar1.desc':
    '同屏驾驭 Codex、Claude Code 与 AGY，不锁死单一供应商，完整保留本地上下文与原生能力。',
  'onboarding.step1.pillar2.title': '跨主机 SSH 与手机 PWA',
  'onboarding.step1.pillar2.desc':
    '无缝连接本机与多台 SSH 远端工作区，离开桌面时通过手机 PWA 随时查看进展与确认审批。',
  'onboarding.step1.pillar3.title': '实时用量与额度洞察',
  'onboarding.step1.pillar3.desc':
    '跨主机汇总 Token 消耗与成本账本，清晰呈现原生限流窗口与用户月度预算剩余。',
  'onboarding.step1.pillar4.title': '零代码风险插件生态',
  'onboarding.step1.pillar4.desc':
    '声明式 sovrel-plugin-v2 清单经服务端严格校验，开箱即用精选提示词、工作流与状态卡。',

  'onboarding.step2.title': '本机 CLI 环境自动检测',
  'onboarding.step2.subtitle':
    '自动检查本机 Codex、Claude Code 与 AGY 可用状态及版本，缺失时可直接按指引安装。',
  'onboarding.step2.hostLabel': '当前检测主机：{host}',
  'onboarding.step2.noHost':
    '尚未检测到本机主机配置，点击“重新探测”将自动准备默认本机主机。',
  'onboarding.step2.status.available': '已就绪',
  'onboarding.step2.status.missing': '未检测到',
  'onboarding.step2.status.unsupported': '暂不支持',
  'onboarding.step2.status.unknown': '待检测',
  'onboarding.step2.versionLabel': '版本 {version}',
  'onboarding.step2.installHint.codex':
    '安装指引：npm i -g @openai/codex，完成后执行 codex login',
  'onboarding.step2.installHint.claude':
    '安装指引：npm i -g @anthropic-ai/claude-code，完成后执行 claude 登录',
  'onboarding.step2.installHint.agy':
    '安装指引：安装 Antigravity CLI 并确认 agy 命令已在系统 PATH 中',
  'onboarding.step2.probeError': '环境探测未能完成：{detail}',

  'onboarding.step3.title': '快捷外观与字号预设',
  'onboarding.step3.subtitle':
    '选择最舒适的界面主题与阅读字号，修改立即生效并可随时在设置抽屉微调。',
  'onboarding.step3.themeLabel': '色彩主题',
  'onboarding.step3.themeDark': '深色工业风',
  'onboarding.step3.themeLight': '浅色高对比',
  'onboarding.step3.themeSystem': '跟随系统',
  'onboarding.step3.fontLabel': '阅读字号',
  'onboarding.step3.fontCompact': '舒适紧凑',
  'onboarding.step3.fontStandard': '标准',
  'onboarding.step3.fontLarge': '大字号',
  'onboarding.step3.fontXLarge': '超大字号',
  'onboarding.step3.previewBadge': '实时预览',
  'onboarding.step3.previewTitle': 'Sovrel 工作台排版预览',
  'onboarding.step3.previewBody':
    '多 Agent 对话流、代码差异与状态卡都会立即响应当前主题与字号预设。',

  'onboarding.step4.title': '快捷键与上手提示',
  'onboarding.step4.subtitle':
    '掌握这 3 组高频快捷键，零鼠标切换工作域、双栏对比与随时唤起浮窗。',
  'onboarding.step4.shortcut1.keys': 'Alt + 1..5',
  'onboarding.step4.shortcut1.title': '工作域极速切换',
  'onboarding.step4.shortcut1.desc':
    '在会话、编排、节点、用量与扩展五大一级工作域之间一键直达。',
  'onboarding.step4.shortcut2.keys': 'Ctrl + \\',
  'onboarding.step4.shortcut2.title': '双栏分屏并行对照',
  'onboarding.step4.shortcut2.desc':
    '快速开启或收起副分屏，边看主会话边对照终端输出、代码变更或另一 Agent。',
  'onboarding.step4.shortcut3.keys': 'Ctrl + Shift + Space',
  'onboarding.step4.shortcut3.title': '全局快捷浮窗（Quick Compose）',
  'onboarding.step4.shortcut3.desc':
    '在桌面任意窗口随时唤起输入浮窗，极速派发任务而不打断当前工作流。',
  'onboarding.step4.reopenHint':
    '点击“开始使用”将记住已完成状态，后续仍可随时重新打开引导。',

  'onboarding.bundle.title': '插件 Bundle JSON 一键导出 / 导入',
  'onboarding.bundle.subtitle':
    '将已安装或精选插件清单打包为 JSON 复用；导入时每条清单都会逐个经过服务端校验与受控安装。',
  'onboarding.bundle.exportInstalled': '导出已安装 Bundle',
  'onboarding.bundle.exportAll': '导出全部精选 Bundle',
  'onboarding.bundle.importFile': '选择 JSON 文件',
  'onboarding.bundle.validate': '校验并预览导入',
  'onboarding.bundle.validating': '逐条校验中…',
  'onboarding.bundle.installValid': '安装通过项（{count}）',
  'onboarding.bundle.installing': '正在安装…',
  'onboarding.bundle.placeholder':
    '粘贴 { "plugins": [ ... ] } 或插件清单 JSON 数组…',
  'onboarding.bundle.editorLabel': '插件 Bundle JSON 文本框',
  'onboarding.bundle.exportedNotice':
    '已导出包含 {count} 个插件清单的 Bundle JSON。',
  'onboarding.bundle.parseError': 'Bundle JSON 解析失败：{detail}',
  'onboarding.bundle.emptyError':
    'Bundle 中未找到插件清单（需要 plugins 数组或清单数组）。',
  'onboarding.bundle.previewSummary':
    '校验完成：{valid} 个通过，{invalid} 个未通过。',
  'onboarding.bundle.itemValid': '通过校验',
  'onboarding.bundle.itemInvalid': '校验失败',
  'onboarding.bundle.installSummary':
    'Bundle 安装完成：成功 {installed} 个，跳过或失败 {failed} 个。',

  'onboarding.action.startTour': '开始功能导览',
  'onboarding.tour.dialogLabel': 'Sovrel 重点功能导览',
  'onboarding.tour.progress': '第 {current} / {total} 步',
  'onboarding.tour.prev': '上一步',
  'onboarding.tour.next': '下一步',
  'onboarding.tour.skip': '跳过导览',
  'onboarding.tour.finish': '完成导览',
  'onboarding.tour.replayHint': '之后可随时在“设置 → 通用”中重新打开导览或向导。',
  'onboarding.tour.step.activityBar.title': '功能导航栏（Alt+1..8）',
  'onboarding.tour.step.activityBar.desc':
    '快速切换原生会话、工作区会话、项目排期、规划编排、远程监控、扩展、用量与定时计划；鼠标悬停图标可查看详细说明。',
  'onboarding.tour.step.rail.title': '主机与工作区侧边栏',
  'onboarding.tour.step.rail.desc':
    '按主机与项目目录组织所有会话，支持跨主机搜索、筛选、新建会话与任务工作区管理。',
  'onboarding.tour.step.tabs.title': '多标签与分屏工作台',
  'onboarding.tour.step.tabs.desc':
    '在同一行快速切换已打开的会话、终端或 Web 服务标签，支持鼠标滚轮横向滚动与 Ctrl+\\ 双栏分屏对照。',
  'onboarding.tour.step.commandPalette.title': '全局命令面板（Ctrl+K）',
  'onboarding.tour.step.commandPalette.desc':
    '一键检索会话、切换功能域或触发常用操作，减少鼠标往返。',
  'onboarding.tour.step.inspector.title': '右侧检查器切换',
  'onboarding.tour.step.inspector.desc':
    '在文件变更、Git Diff、交互终端、Web 预览与并行 Worker 面板之间即时切换，与主对话并行查看。',
  'onboarding.tour.step.footer.title': '审批收件箱与设置',
  'onboarding.tour.step.footer.desc':
    '底部集中处理待审批请求并打开设置中心；你也可以随时在“设置 → 通用”重放新手向导与本导览。',
  'onboarding.import.tab': '导入工作区',
  'onboarding.import.title': '扫描并导入已有 CLI 工作区',
  'onboarding.import.subtitle': '可选步骤：自动发现本机 Codex、Claude、AGY 与 Paseo 已使用过的项目目录，勾选后一键导入。',
  'onboarding.import.scanBtn': '重新扫描',
  'onboarding.import.scanning': '正在扫描已有 CLI 工作区…',
  'onboarding.import.empty': '未在当前本机 CLI 配置中发现待导入的新工作区，可直接跳过此步。',
  'onboarding.import.error': '扫描工作区失败：{detail}',
  'onboarding.import.skipStep': '跳过此步',
  'onboarding.import.importBtn': '导入已选（{count}）',
  'onboarding.import.importing': '正在导入…',
  'onboarding.import.importedNotice': '已导入 {count} 个工作区。',
  'onboarding.import.filterAll': '全部',
} as const;
