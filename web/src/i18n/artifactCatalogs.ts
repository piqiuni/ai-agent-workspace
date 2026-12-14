import { registerCatalogMessages } from './store';

export const artifactEn = {
  'pm.artifacts.title': 'Artifacts', 'pm.artifacts.empty': 'No artifacts',
  'pm.artifacts.all': 'All kinds', 'pm.artifacts.since': 'Since',
  'pm.artifacts.preview': 'Preview', 'pm.artifacts.compare': 'Compare version',
  'pm.artifacts.accept': 'Accept this version', 'pm.artifacts.revoke': 'Revoke acceptance',
  'pm.artifacts.accepted': 'Accepted', 'pm.artifacts.pending': 'Awaiting review',
  'pm.artifacts.available': 'Available', 'pm.artifacts.missing': 'Missing source',
  'pm.artifacts.unverified': 'Metadata only', 'pm.artifacts.stale': 'Source changed',
  'pm.artifacts.metadata': 'No text preview', 'pm.artifacts.register': 'Register artifact',
  'pm.artifacts.name': 'Title', 'pm.artifacts.workspace': 'Workspace ID',
  'pm.artifacts.path': 'Relative path or external URL', 'pm.artifacts.kind': 'Kind',
  'pm.artifacts.note': 'Review note', 'pm.artifacts.version': 'Version',
  'pm.artifacts.file': 'File', 'pm.artifacts.diff': 'Diff', 'pm.artifacts.report': 'Report',
  'pm.artifacts.media': 'Media', 'pm.artifacts.external': 'External link',
  'pm.artifacts.refresh': 'Refresh', 'pm.artifacts.bytes': 'Bytes',
  'pm.artifacts.new': 'New artifact', 'pm.artifacts.identity': 'Artifact',
  'pm.artifacts.task': 'Task reference', 'pm.artifacts.run': 'Run ID',
  'pm.artifacts.criterion': 'Acceptance criterion reference', 'pm.artifacts.target': 'Review target',
  'pm.artifacts.unknown': 'Outcome unknown. Refresh to check the stored receipt before another change.',
  'pm.artifacts.storage': 'Browser storage unavailable. Changes are blocked.',
} as const;
export const artifactZh = {
  'pm.artifacts.title': '成果', 'pm.artifacts.empty': '暂无成果',
  'pm.artifacts.all': '所有类型', 'pm.artifacts.since': '起始日期',
  'pm.artifacts.preview': '预览', 'pm.artifacts.compare': '对比版本',
  'pm.artifacts.accept': '验收此版本', 'pm.artifacts.revoke': '撤销验收',
  'pm.artifacts.accepted': '已验收', 'pm.artifacts.pending': '待审阅',
  'pm.artifacts.available': '可用', 'pm.artifacts.missing': '来源已缺失',
  'pm.artifacts.unverified': '仅元信息', 'pm.artifacts.stale': '来源已变更',
  'pm.artifacts.metadata': '无文本预览', 'pm.artifacts.register': '登记成果',
  'pm.artifacts.name': '标题', 'pm.artifacts.workspace': '工作区 ID',
  'pm.artifacts.path': '相对路径或外部链接', 'pm.artifacts.kind': '类型',
  'pm.artifacts.note': '审阅说明', 'pm.artifacts.version': '版本',
  'pm.artifacts.file': '文件', 'pm.artifacts.diff': '差异', 'pm.artifacts.report': '报告',
  'pm.artifacts.media': '媒体', 'pm.artifacts.external': '外部链接',
  'pm.artifacts.refresh': '刷新', 'pm.artifacts.bytes': '字节',
  'pm.artifacts.new': '新成果', 'pm.artifacts.identity': '成果',
  'pm.artifacts.task': '任务引用', 'pm.artifacts.run': 'Run ID',
  'pm.artifacts.criterion': '验收标准引用', 'pm.artifacts.target': '验收对象',
  'pm.artifacts.unknown': '结果未知。请刷新核对已存回执后再操作。',
  'pm.artifacts.storage': '浏览器存储不可用，已阻止写入。',
} as const;
const checkedEnglish: Record<keyof typeof artifactZh, string> = artifactEn;
registerCatalogMessages('en-US', checkedEnglish);
registerCatalogMessages('zh-CN', artifactZh);
