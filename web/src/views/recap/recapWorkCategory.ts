import type { RecapDocumentRecord } from '../../lib/api/recap';

export type RecapWorkCategory = 'coding' | 'writing' | 'data';

const CODING_RE =
  /\b(code|coding|bug|fix|pr|commit|refactor|test|api|ui|css|typescript|rust|build|deploy|branch|worktree|component|server|route|schema|migration|ci)\b|代码|修复|开发|重构|测试|接口|分支|构建|部署|组件|路由|联调|前端|后端|缺陷/gi;

const WRITING_RE =
  /\b(doc|docs|spec|prd|readme|note|notes|write|writing|draft|summary|plan|review|article|report|copy|i18n|proposal|meeting|agenda)\b|文档|写作|文案|复盘|方案|总结|纪要|需求|规范|报告|规划|翻译|笔记|草稿|评审/gi;

const DATA_RE =
  /\b(data|sql|csv|json|dataset|metric|metrics|analytics|query|table|chart|pipeline|etl|token|usage|benchmark|excel|pandas|notebook)\b|数据|报表|统计|分析|指标|表格|清洗|查询|看板|用量|采集|训练|评测|账本/gi;

function countMatches(text: string, pattern: RegExp): number {
  const matches = text.match(pattern);
  return matches ? matches.length : 0;
}

/**
 * Classifies a daily recap document into a dominant work category using
 * lightweight bilingual keyword scoring over the generated summary and notes.
 */
export function classifyRecapWorkCategory(
  doc: Pick<RecapDocumentRecord, 'generatedMarkdown' | 'notesMarkdown' | 'status'> | null | undefined,
): RecapWorkCategory | null {
  if (!doc || doc.status === 'empty') return null;
  const text = `${doc.generatedMarkdown ?? ''}\n${doc.notesMarkdown ?? ''}`.trim();
  if (!text) return null;

  const coding = countMatches(text, CODING_RE);
  const writing = countMatches(text, WRITING_RE);
  const data = countMatches(text, DATA_RE);
  const max = Math.max(coding, writing, data);
  if (max === 0) return 'writing';
  if (coding >= writing && coding >= data) return 'coding';
  if (data >= coding && data >= writing) return 'data';
  return 'writing';
}
